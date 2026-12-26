import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, relative, sep } from 'node:path';
import { seedPipelineCache } from '../../../src/pipeline-cache.js';

export function pipelineRunIn(
  folder: string,
  shaderBytes: number,
  pipelines: Readonly<Record<string, Buffer>> | null,
  app = 'Game',
): string {
  const data = join(folder, 'user', 'Godot', 'app_userdata', app);
  mkdirSync(join(data, 'shader_cache'), { recursive: true });
  writeFileSync(join(data, 'shader_cache', 'a.bin'), 'x'.repeat(shaderBytes));
  if (pipelines !== null) {
    mkdirSync(join(data, 'vulkan'), { recursive: true });
    for (const [name, bytes] of Object.entries(pipelines)) {
      writeFileSync(join(data, 'vulkan', name), bytes);
    }
  }
  return join(folder, 'user');
}

export function pipelineFilesOf(user: string, app = 'Game'): Record<string, Buffer> {
  const vulkan = join(user, 'Godot', 'app_userdata', app, 'vulkan');
  if (!existsSync(vulkan)) {
    return {};
  }
  return Object.fromEntries(readdirSync(vulkan).map((name) => [name, readFileSync(join(vulkan, name))]));
}

export function pipelineScratch(): { scratch: string; home: string; project: string; godot: string } {
  const scratch = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-vulkan-'));
  const project = join(scratch, 'game');
  const godot = join(scratch, 'godot.exe');
  mkdirSync(project);
  writeFileSync(godot, 'engine');
  return { scratch, home: join(scratch, 'home'), project, godot };
}

export const PIPELINE_FILE_NAME = 'pipelines.forward_plus.GPU.cache';

export function shaderRunIn(folder: string, files: Readonly<Record<string, string>>): string {
  const cache = join(folder, 'user', 'Godot', 'app_userdata', 'Game', 'shader_cache');
  for (const [name, bytes] of Object.entries(files)) {
    mkdirSync(dirname(join(cache, name)), { recursive: true });
    writeFileSync(join(cache, name), bytes);
  }
  return join(folder, 'user');
}

export async function shadersSeededFor(
  scratch: string,
  name: string,
  project: string,
  godot: string,
  home: string,
): Promise<Record<string, string>> {
  const user = join(scratch, name, 'user');
  await seedPipelineCache(user, project, godot, home);
  const cache = join(user, 'Godot', 'app_userdata', 'Game', 'shader_cache');
  return Object.fromEntries(
    readdirSync(cache, { recursive: true, withFileTypes: true })
      .filter((entry) => entry.isFile())
      .map((entry) => [
        relative(cache, join(entry.parentPath, entry.name)).split(sep).join('/'),
        readFileSync(join(entry.parentPath, entry.name), 'utf8'),
      ]),
  );
}
