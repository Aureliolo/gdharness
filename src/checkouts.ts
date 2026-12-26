import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { basename, dirname, join, relative, resolve } from 'node:path';
import { isGodotProject, isSameDirectory } from './paths.js';
import { gitCheckoutOf, gitTopOf } from './repository.js';

export function mainCheckoutOf(projectPath: string): string | null {
  const found = gitCheckoutOf(projectPath);
  if (found === null || !found.linked || found.separate === true) {
    return null;
  }
  const { top, common } = found;
  if (basename(common) !== '.git') {
    return null;
  }
  const main = join(dirname(common), relative(top, resolve(projectPath)));
  return isSameDirectory(main, projectPath) || !isGodotProject(main) ? null : main;
}

export function worktreeCheckoutsOf(projectPath: string): string[] {
  const top = gitTopOf(projectPath);
  if (top === null) {
    return [];
  }
  const listed = join(top, '.git', 'worktrees');
  if (!statSync(join(top, '.git')).isDirectory() || !existsSync(listed)) {
    return [];
  }
  const below = relative(top, resolve(projectPath));
  return readdirSync(listed).flatMap((name) => {
    const pointer = join(listed, name, 'gitdir');
    if (!existsSync(pointer)) {
      return [];
    }
    const checkout = dirname(resolve(listed, name, readFileSync(pointer, 'utf8').trim()));
    const project = join(checkout, below);
    return isGodotProject(project) ? [project] : [];
  });
}
