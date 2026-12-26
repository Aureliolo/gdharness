import { isRecord } from './records.js';

function addonOf(path: string): string | undefined {
  return /^res:\/\/addons\/([^/]+)\//.exec(path)?.[1];
}

export function withAddonPathsCounted(paths: readonly string[]): {
  own: string[];
  inAddons: Record<string, number>;
} {
  const own: string[] = [];
  const inAddons: Record<string, number> = {};
  for (const path of paths) {
    const addon = addonOf(path);
    if (addon === undefined) {
      own.push(path);
    } else {
      inAddons[addon] = (inAddons[addon] ?? 0) + 1;
    }
  }
  return { own, inAddons };
}

export function classesWithAddonsCounted(
  classes: readonly unknown[],
  listed: ReadonlySet<string>,
): { classes: unknown[]; inAddons: Record<string, number> } {
  const kept: unknown[] = [];
  const inAddons: Record<string, number> = {};
  for (const entry of classes) {
    const path = isRecord(entry) ? entry['path'] : '';
    const addon = addonOf(typeof path === 'string' ? path : '');
    if (addon === undefined || listed.has(addon)) {
      kept.push(entry);
    } else {
      inAddons[addon] = (inAddons[addon] ?? 0) + 1;
    }
  }
  return { classes: kept, inAddons };
}

export function withAddonClassesCounted(
  rebuilt: Readonly<Record<string, unknown>>,
  listed: ReadonlyMap<string, string>,
): Record<string, unknown> {
  const counted: Record<string, unknown> = { ...rebuilt };
  for (const key of ['added', 'changed']) {
    const names = rebuilt[key];
    if (!Array.isArray(names)) {
      continue;
    }
    const own: unknown[] = [];
    const perAddon: Record<string, number> = {};
    for (const name of names) {
      const addon = addonOf(listed.get(String(name)) ?? '');
      if (addon === undefined) {
        own.push(name);
      } else {
        perAddon[addon] = (perAddon[addon] ?? 0) + 1;
      }
    }
    if (Object.keys(perAddon).length > 0) {
      counted[key] = own;
      counted[`${key}InAddons`] = perAddon;
    }
  }
  return counted;
}
