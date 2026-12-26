import assert from 'node:assert/strict';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { spawnSyncHidden } from '../../../src/spawn.js';
import { asArray } from '../json.js';
import { resolveGodotPath } from './scene-projects.js';

export function assertLoads(project: string, scene: string, names: readonly string[]): void {
  const loaded = loadedNames(project, scene);
  if (loaded !== null) {
    assert.deepEqual(loaded, names, `${scene} loads after the move`);
  }
}

function headlessOutput(project: string, runner: string): string | null {
  const godotPath = resolveGodotPath();
  if (!godotPath) {
    if (process.env['GDHARNESS_REQUIRE_GODOT']) {
      throw new Error('GDHARNESS_REQUIRE_GODOT is set and GODOT_PATH names no existing file.');
    }
    console.log('loading the moved scene skipped (Godot not found)');
    return null;
  }
  writeFileSync(join(project, 'runner.gd'), runner);
  const run = spawnSyncHidden(godotPath, ['--headless', '--path', project, '--script', 'res://runner.gd'], {
    encoding: 'utf8',
    timeout: 120000,
  });
  return `${run.stdout}\n${run.stderr}`;
}

export function loadedNames(project: string, scene: string): string[] | null {
  const output = headlessOutput(
    project,
    [
      'extends SceneTree',
      '',
      '',
      'func _init() -> void:',
      `\tvar packed: PackedScene = load("${scene}")`,
      '\tvar names: Array[String] = []',
      '\tif packed != null:',
      '\t\tvar root: Node = packed.instantiate()',
      '\t\tnames.append(str(root.name))',
      '\t\tfor child: Node in root.get_children():',
      '\t\t\tnames.append(str(child.name))',
      '\tprint("NAMES " + JSON.stringify(names))',
      '\tquit(0)',
      '',
    ].join('\n'),
  );
  if (output === null) {
    return null;
  }
  const answered = /NAMES (\[.*\])/.exec(output)?.[1];
  assert.ok(answered !== undefined, output);
  return asArray(JSON.parse(answered)).map(String);
}

export function assertScriptsLoad(
  project: string,
  scripts: readonly string[],
  absent: readonly string[] = [],
): void {
  const output = headlessOutput(
    project,
    [
      'extends SceneTree',
      '',
      '',
      'func _init() -> void:',
      '\tvar answers: Array[String] = []',
      ...scripts.flatMap((path, at) => [
        `\tvar script${at}: Script = load("${path}")`,
        `\tanswers.append(str(script${at} != null and script${at}.can_instantiate()))`,
      ]),
      ...absent.map((path) => `\tanswers.append(str(not ResourceLoader.exists("${path}")))`),
      '\tprint("ANSWERS " + JSON.stringify(answers))',
      '\tquit(0)',
      '',
    ].join('\n'),
  );
  if (output !== null) {
    const answered = /ANSWERS (\[.*\])/.exec(output)?.[1];
    assert.ok(answered !== undefined, output);
    assert.deepEqual(
      asArray(JSON.parse(answered)).map(String),
      [...scripts, ...absent].map(() => 'true'),
      `${scripts.join(', ')} load${absent.length > 0 ? ` and ${absent.join(', ')} name no file` : ''}: ${output}`,
    );
  }
}

export function assertResourcesExist(project: string, paths: readonly string[]): void {
  const output = headlessOutput(
    project,
    [
      'extends SceneTree',
      '',
      '',
      'func _init() -> void:',
      `\tvar paths: Array = JSON.parse_string(${JSON.stringify(JSON.stringify(paths))})`,
      '\tvar answers: Array[String] = []',
      '\tfor path: String in paths:',
      '\t\tanswers.append(str(ResourceLoader.exists(path)))',
      '\tprint("ANSWERS " + JSON.stringify(answers))',
      '\tquit(0)',
      '',
    ].join('\n'),
  );
  if (output !== null) {
    const answered = /ANSWERS (\[.*\])/.exec(output)?.[1];
    assert.ok(answered !== undefined, output);
    assert.deepEqual(
      asArray(JSON.parse(answered)).map(String),
      paths.map(() => 'true'),
      `${paths.join(', ')} name a file: ${output}`,
    );
  }
}
