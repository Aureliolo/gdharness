export const EVERY_FILE = 'res://';

export const EVERY_NAME = 'names:';

export const CACHE_HELD = 'cache:';

export const TREE = 'tree:';

export const EXTENSION_LIST = 'res://.godot/extension_list.cfg';

export const isScript = (under: string): boolean => under.endsWith('.gd');

export const ADDON = /^res:\/\/addons\/[^/]+\//;

export function listed(inputs: ReadonlySet<string>): string[] {
  return inputs.has(EVERY_FILE)
    ? [EVERY_FILE]
    : [...inputs].filter((path) => !path.startsWith(CACHE_HELD)).toSorted();
}

export function inputPath(path: string): string | null {
  if (path === EVERY_FILE || path === EVERY_NAME || path.startsWith(CACHE_HELD) || path.startsWith(TREE)) {
    return path;
  }
  if (path === EXTENSION_LIST) {
    return path;
  }
  if (!path.startsWith('res://') || path.startsWith('res://.godot/') || path === '') {
    return null;
  }
  const addon = ADDON.exec(path)?.[0];
  if (addon !== undefined && !isScript(path)) {
    return addon;
  }
  return path.replace(/\/+$/, '');
}
