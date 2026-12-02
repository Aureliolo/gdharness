import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runImport } from '../../../src/headless.js';
import { asArray, get } from '../json.js';
import { parseTextContent, textOf } from '../json-rpc.js';
import { reservePort, ServerProcess } from '../server.js';
import { resolveGodotPath } from './scene-projects.js';
import { LINKED_DESK, writeTree } from './scene-trees.js';

export const LINK_OUT_LEFT =
  'a link that leads out of the project, so no scene reached only through it was read or changed';

export function deskKin(root: string, deskPath = 'res://desk.tscn'): string {
  return (
    `[gd_scene format=3]\n\n[ext_resource type="PackedScene" path="${deskPath}" id="1_desk"]\n\n` +
    `[node name="${root}" type="Node3D"]\n\n[node name="Desk" parent="." instance=ExtResource("1_desk")]\n\n` +
    '[node name="Lamp" parent="Desk/Top"]\nvisible = false\n\n[editable path="Desk"]\n'
  );
}

export interface LinkedProject {
  project: string;
  real: string;
  outside: string;
  call: (name: string, args: Record<string, unknown>) => Promise<unknown>;
  /**
   * The text of the answer, which a refusal is, where `call` reads the JSON of one that is not.
   */
  say: (name: string, args: Record<string, unknown>) => Promise<string>;
  fileOf: (file: string) => string;
}

/**
 * Runs [param body] on a project holding desk.tscn and [param files], beside `outside` holding [param outsideFiles].
 * [param link] makes the links after import and answers false when the platform refuses one, which skips the case.
 * [param through] gives the server a junction to the project, [param spelt] the path it answers for it.
 */
export async function withLinksOut(
  label: string,
  fixture: {
    files: Record<string, string>;
    outside?: Record<string, string>;
    through?: boolean;
    spelt?: (real: string) => string;
  },
  link: (real: string, outside: string) => boolean,
  body: (at: LinkedProject) => Promise<void>,
): Promise<void> {
  const godotPath = resolveGodotPath();
  if (!godotPath) {
    if (process.env['GDHARNESS_REQUIRE_GODOT']) {
      throw new Error('GDHARNESS_REQUIRE_GODOT is set and GODOT_PATH names no existing file.');
    }
    console.log(`${label} regression skipped (Godot not found)`);
    return;
  }
  const root = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-kinlink-'));
  const runtimeDir = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-kinlink-rt-'));
  const real = join(root, 'project');
  const outside = join(root, 'outside');
  writeTree(real, {
    'project.godot': 'config_version=5\n\n[application]\n\nconfig/name="Kin"\n',
    'desk.tscn': LINKED_DESK,
    ...fixture.files,
  });
  mkdirSync(outside, { recursive: true });
  writeTree(outside, fixture.outside ?? {});
  const project = fixture.through === true ? join(root, 'via') : (fixture.spelt?.(real) ?? real);
  if (fixture.through === true) {
    symlinkSync(real, project, 'junction');
  }
  let server: ServerProcess | null = null;
  try {
    const imported = await runImport(godotPath, real);
    assert.ok(imported.ok, `the fixture's first import failed: ${JSON.stringify(imported)}`);
    if (!link(real, outside)) {
      console.log(`${label} regression skipped (the platform refused a link)`);
      return;
    }
    server = new ServerProcess({
      env: {
        GODOT_PATH: godotPath,
        GDHARNESS_PROJECT: project,
        GDHARNESS_BRIDGE_PORT: String(await reservePort()),
        GDHARNESS_LSP_PORT: String(await reservePort()),
        GDHARNESS_RUNTIME_DIR: runtimeDir,
      },
    });
    await server.initialize('kin-link-out');
    const serving = server;
    await body({
      project,
      real,
      outside,
      call: async (name, args) =>
        parseTextContent(
          await serving.request(
            'tools/call',
            { name, arguments: { projectPath: project, ...args } },
            240_000,
          ),
        ),
      say: async (name, args) =>
        textOf(
          await serving.request(
            'tools/call',
            { name, arguments: { projectPath: project, ...args } },
            240_000,
          ),
        ) ?? '',
      fileOf: (file) => readFileSync(join(real, file), 'utf8'),
    });
  } finally {
    await server?.stop();
    rmSync(root, { recursive: true, force: true });
    rmSync(runtimeDir, { recursive: true, force: true });
  }
}

export function linksLeft(answer: unknown): string[] {
  const rows = asArray(get(answer, 'notFollowed') ?? []).filter(
    (row) => get(row, 'reason') === LINK_OUT_LEFT,
  );
  return rows.map((row) => String(get(row, 'scenePath'))).toSorted();
}

export async function renameTheTop(at: LinkedProject): Promise<unknown> {
  return await at.call('scene_node', {
    op: 'set',
    scenePath: 'desk.tscn',
    nodePath: 'Top',
    properties: { name: 'Surface' },
  });
}

export function lampParent(scene: string): string | undefined {
  return /name="Lamp" parent="([^"]+)"/.exec(scene)?.[1];
}

export function followedOf(answer: unknown): string[] {
  return asArray(get(answer, 'followed') ?? [])
    .map(String)
    .toSorted();
}
