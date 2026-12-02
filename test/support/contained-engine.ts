import { cpSync, existsSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

/**
 * A copy of the engine marked self-contained, so its editor data lives in `home/editor_data`.
 * A macOS bundle is copied whole with the marker beside it, and the Windows console executable
 * with the one it starts.
 */
export function containedEngine(godotPath: string, home: string): string {
  const bundle = /^(.*\.app)[\\/]Contents[\\/]MacOS[\\/][^\\/]+$/.exec(godotPath)?.[1];
  let engine: string;
  if (bundle !== undefined) {
    const copied = join(home, 'Godot.app');
    cpSync(bundle, copied, { recursive: true });
    engine = join(copied, godotPath.slice(bundle.length));
  } else {
    engine = join(home, godotPath.split(/[\\/]/).pop() ?? 'godot');
    cpSync(godotPath, engine);
    const windowed = godotPath.replace(/_console(\.exe)$/i, '$1');
    if (windowed !== godotPath && existsSync(windowed)) {
      cpSync(windowed, join(home, windowed.split(/[\\/]/).pop() ?? 'godot.exe'));
    }
  }
  writeFileSync(join(home, '._sc_'), '');
  return engine;
}
