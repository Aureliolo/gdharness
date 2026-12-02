import { constants, getPriority } from 'node:os';

const WINDOWS_CLASSES = new Map<number, string>([
  [constants.priority.PRIORITY_LOW, 'idle'],
  [constants.priority.PRIORITY_BELOW_NORMAL, 'below normal'],
  [constants.priority.PRIORITY_NORMAL, 'normal'],
  [constants.priority.PRIORITY_ABOVE_NORMAL, 'above normal'],
  [constants.priority.PRIORITY_HIGH, 'high'],
  [constants.priority.PRIORITY_HIGHEST, 'realtime'],
]);

/**
 * [param value], a priority as Node reads it, named as the platform names it: a class such as
 * `normal` on Windows, `nice 0` elsewhere.
 */
export function priorityNamed(value: number, platform: NodeJS.Platform = process.platform): string {
  return platform === 'win32'
    ? (WINDOWS_CLASSES.get(value) ?? `priority ${String(value)}`)
    : `nice ${String(value)}`;
}

export function priorityOf(pid: number): string | null {
  try {
    return priorityNamed(getPriority(pid));
  } catch {
    return null;
  }
}
