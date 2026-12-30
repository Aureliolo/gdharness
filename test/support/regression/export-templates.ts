import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { spawnSyncHidden } from '../../../src/spawn.js';

// A pack is exported without templates, but the preset is refused without the files being there.
export function withBlankTemplates(godotPath: string, data: string): NodeJS.ProcessEnv {
  const version = spawnSyncHidden(godotPath, ['--version'], { encoding: 'utf8' }).stdout.trim();
  const templates = join(
    data,
    process.platform === 'win32'
      ? join('Godot', 'export_templates')
      : process.platform === 'darwin'
        ? join('Library', 'Application Support', 'Godot', 'export_templates')
        : join('godot', 'export_templates'),
    version.slice(0, version.indexOf('.stable') + '.stable'.length),
  );
  mkdirSync(templates, { recursive: true });
  for (const name of [
    'linux_debug.x86_64',
    'linux_release.x86_64',
    'linux_debug.arm64',
    'linux_release.arm64',
  ]) {
    writeFileSync(join(templates, name), '');
  }
  return {
    ...process.env,
    APPDATA: data,
    XDG_DATA_HOME: data,
    ...(process.platform === 'darwin' ? { HOME: data } : {}),
  };
}

export const PACK_PRESET =
  '[preset.0]\n\nname="Pack"\nplatform="Linux"\nrunnable=true\nexport_filter="all_resources"\n' +
  'include_filter=""\nexclude_filter=""\nexport_path=""\n\n[preset.0.options]\n\nbinary_format/architecture="x86_64"\n';
