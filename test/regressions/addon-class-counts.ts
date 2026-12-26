import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { asArray, get, text } from '../support/json.js';
import type { JsonRpcMessage } from '../support/json-rpc.js';
import { parseTextContent, textOf } from '../support/json-rpc.js';
import { resolveGodotPath } from '../support/regression/scene-projects.js';
import { reservePort, ServerProcess } from '../support/server.js';

export async function testTheProjectsOwnClassesAreListedAndAnAddonsCounted(): Promise<void> {
  const godotPath = resolveGodotPath();
  if (!godotPath) {
    if (process.env['GDHARNESS_REQUIRE_GODOT']) {
      throw new Error('GDHARNESS_REQUIRE_GODOT is set and GODOT_PATH names no existing file.');
    }
    console.log('project classes regression skipped (Godot not found)');
    return;
  }
  const project = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-classes-'));
  const runtimeDir = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-classes-rt-'));
  const files: Record<string, string> = {
    'project.godot': 'config_version=5\n\n[application]\n\nconfig/name="Classes"\n',
    'hero.gd': 'class_name Hero\nextends Node\n',
    'addons/kit/part.gd': 'class_name SharedPart\nextends RefCounted\n',
    'addons/kit/deep/whole.gd': 'class_name SharedWhole\nextends RefCounted\n',
    'addons/tool/tool.gd': 'class_name ToolMain\nextends RefCounted\n',
  };
  for (const [path, content] of Object.entries(files)) {
    mkdirSync(dirname(join(project, path)), { recursive: true });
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
  const info = async (args: Record<string, unknown>): Promise<JsonRpcMessage> =>
    await server.request(
      'tools/call',
      { name: 'project_info', arguments: { projectPath: project, include: ['classes'], ...args } },
      240_000,
    );
  const section = async (args: Record<string, unknown>): Promise<unknown[]> => {
    const answered = parseTextContent(await info(args));
    const classes = get(answered, 'classes');
    return [
      asArray(get(classes, 'classes')).map(
        (entry) => `${text(get(entry, 'name'))} ${text(get(entry, 'path'))}`,
      ),
      get(classes, 'inAddons'),
      get(classes, 'count'),
    ];
  };
  try {
    await server.initialize('classes-engine');
    assert.deepEqual(await section({}), [['Hero res://hero.gd'], { kit: 2, tool: 1 }, 4]);
    assert.deepEqual(await section({ addonClasses: ['kit'] }), [
      [
        'Hero res://hero.gd',
        'SharedPart res://addons/kit/part.gd',
        'SharedWhole res://addons/kit/deep/whole.gd',
      ],
      { tool: 1 },
      4,
    ]);
    assert.deepEqual(await section({ addonClasses: ['tool', 'kit'] }), [
      [
        'Hero res://hero.gd',
        'SharedPart res://addons/kit/part.gd',
        'SharedWhole res://addons/kit/deep/whole.gd',
        'ToolMain res://addons/tool/tool.gd',
      ],
      undefined,
      4,
    ]);
    assert.equal(
      textOf(await info({ addonClasses: ['kits'] })),
      'addonClasses names kits, and no folder of that name under res://addons declares a class. The addons declaring classes are kit, tool.',
    );
  } finally {
    await server.stop();
    rmSync(project, { recursive: true, force: true });
    rmSync(runtimeDir, { recursive: true, force: true });
  }
}
