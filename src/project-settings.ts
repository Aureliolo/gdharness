import { existsSync, readFileSync } from 'node:fs';
import { parseProjectGodot } from './resources.js';

export function capsFrames(projectPath: string): boolean {
  const file = `${projectPath}/project.godot`;
  if (!existsSync(file)) {
    return false;
  }
  const cap = parseProjectGodot(readFileSync(file, 'utf8'))['application']?.['run/max_fps'];
  return typeof cap === 'number' && cap > 0;
}

export function gdUnitFailsOnPushErrors(projectPath: string): boolean {
  const file = `${projectPath}/project.godot`;
  if (!existsSync(file)) {
    return false;
  }
  return parseProjectGodot(readFileSync(file, 'utf8'))['gdunit4']?.['report/godot/push_error'] === true;
}

export function viewportOf(projectPath: string): { width: number; height: number } | null {
  const file = `${projectPath}/project.godot`;
  if (!existsSync(file)) {
    return null;
  }
  const text = readFileSync(file, 'utf8');
  const width = /^window\/size\/viewport_width\s*=\s*(\d+)/m.exec(text)?.[1];
  const height = /^window\/size\/viewport_height\s*=\s*(\d+)/m.exec(text)?.[1];
  return width === undefined || height === undefined
    ? null
    : { width: Number(width), height: Number(height) };
}
