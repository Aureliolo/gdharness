import { lstatSync, realpathSync } from 'node:fs';

interface JoinArguments {
  readonly projectPath: string;
  readonly targets: ReadonlySet<string>;
  readonly references: Map<string, string>;
  readonly resolve: (absolute: string) => string | null;
  readonly entry: (absolute: string) => string | null;
}

export function entryAt(absolute: string): string | null {
  try {
    const found = lstatSync(absolute, { bigint: true });
    return `${found.dev}:${found.ino}`;
  } catch {
    return null;
  }
}

export function reachedAt(absolute: string): string | null {
  try {
    return realpathSync.native(absolute);
  } catch {
    return null;
  }
}

function sameRoute(target: string, moved: string, entry: (path: string) => string | null): boolean {
  const names = (path: string): string[] => path.slice('res://'.length).split('/').filter(Boolean);
  const [wanted, own] = [names(target), names(moved)];
  if (wanted.length !== own.length) {
    return false;
  }
  return wanted.every((_name, at) => {
    const last = at === wanted.length - 1;
    const prefix = (path: string, parts: string[]): string =>
      last ? path : `res://${parts.slice(0, at + 1).join('/')}`;
    const there = entry(prefix(target, wanted));
    return there !== null && there === entry(prefix(moved, own));
  });
}

export function joinedByTheDisk(args: JoinArguments): void {
  const { targets, references, resolve } = args;
  const asked = (ask: (absolute: string) => string | null): ((path: string) => string | null) => {
    const answers = new Map<string, string | null>();
    return (path) => {
      if (!answers.has(path)) {
        answers.set(path, ask(`${args.projectPath}/${path.slice('res://'.length)}`));
      }
      return answers.get(path) ?? null;
    };
  };
  const reach = asked(resolve);
  const entry = asked(args.entry);
  const folderOf = (path: string): string => {
    const parts = path.slice('res://'.length).split('/').filter(Boolean);
    return parts.length < 2 ? 'res://' : `res://${parts.slice(0, -1).join('/')}`;
  };
  interface Moved {
    path: string;
    goesTo: string;
  }
  const group = <T>(map: Map<string, T[]>, key: string, one: T): void => {
    const found = map.get(key);
    if (found === undefined) {
      map.set(key, [one]);
    } else {
      found.push(one);
    }
  };
  const inFolder = new Map<string, Moved[]>();
  for (const [path, goesTo] of references) {
    const folder = reach(folderOf(path));
    if (folder !== null) {
      group(inFolder, folder, { path, goesTo });
    }
  }
  const movedAt = new Map<string, Map<string, Moved[]>>();
  const movedIn = (folder: string): Map<string, Moved[]> => {
    let moved = movedAt.get(folder);
    if (moved === undefined) {
      moved = new Map();
      for (const one of inFolder.get(folder) ?? []) {
        const at = reach(one.path);
        if (at !== null) {
          group(moved, at, one);
        }
      }
      movedAt.set(folder, moved);
    }
    return moved;
  };
  for (const target of targets) {
    const folder = references.has(target) ? null : reach(folderOf(target));
    const at = folder === null || !inFolder.has(folder) ? null : reach(target);
    const goesTo =
      at === null || folder === null
        ? undefined
        : movedIn(folder)
            .get(at)
            ?.find((one) => sameRoute(target, one.path, entry))?.goesTo;
    if (goesTo !== undefined) {
      references.set(target, goesTo);
    }
  }
}
