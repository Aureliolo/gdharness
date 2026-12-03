import { existsSync, readFileSync, statSync } from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import { errorCode, errorMessage } from './errors.js';
import { isSameDirectory, realAsFarAsItExists } from './paths.js';
import { runHidden } from './spawn.js';

export interface GitCheckout {
  readonly top: string;
  readonly common: string;
  readonly linked: boolean;
  /** A `.git` file naming a git folder of its own (`--separate-git-dir`), which has no `commondir`. */
  readonly separate?: true;
}

export function gitTopOf(start: string): string | null {
  let top = resolve(start);
  while (!existsSync(join(top, '.git'))) {
    const up = dirname(top);
    if (up === top) {
      return null;
    }
    top = up;
  }
  return top;
}

/**
 * A linked worktree's `.git` is a file pointing at its entry under the main `.git` (`gitdir:`, absolute or
 * relative), whose `commondir` points at the main one. A `.git` file that cannot be read throws.
 */
export function gitCheckoutOf(start: string): GitCheckout | null {
  const top = gitTopOf(start);
  if (top === null) {
    return null;
  }
  const marker = join(top, '.git');
  if (statSync(marker).isDirectory()) {
    return { top, common: marker, linked: false };
  }
  const pointer = /^gitdir:\s*(.+)$/m.exec(readFileSync(marker, 'utf8'))?.[1]?.trim();
  if (pointer === undefined) {
    return null;
  }
  const entry = resolve(top, pointer);
  const commonFile = join(entry, 'commondir');
  if (!existsSync(commonFile)) {
    return { top, common: entry, linked: true, separate: true };
  }
  return { top, common: resolve(entry, readFileSync(commonFile, 'utf8').trim()), linked: true };
}

/**
 * The folder holding the shared `.git`, so a worktree has its repository's name. The path is resolved
 * first, so another spelling or a link reaches the same name. Null for a bare repository.
 */
export function repositoryNameOf(start: string): string | null {
  try {
    const found = gitCheckoutOf(realAsFarAsItExists(resolve(start)));
    if (found === null) {
      return null;
    }
    const common = realAsFarAsItExists(found.common);
    return basename(common) === '.git' ? basename(dirname(common)) : null;
  } catch {
    return null;
  }
}

const GIT_ANSWER_MS = 5_000;
const GIT_PLACE_VARIABLES = ['GIT_DIR', 'GIT_WORK_TREE', 'GIT_INDEX_FILE', 'GIT_COMMON_DIR'];

type Placed = { common: string; top: string; prefix: string };

async function placeInGit(folder: string, git: string): Promise<Placed | string> {
  const env = { ...process.env };
  for (const name of GIT_PLACE_VARIABLES) {
    delete env[name];
  }
  try {
    const { stdout } = await runHidden(
      git,
      [
        '-C',
        folder,
        'rev-parse',
        '--path-format=absolute',
        '--git-common-dir',
        '--show-toplevel',
        '--show-prefix',
      ],
      { env, timeout: GIT_ANSWER_MS },
    );
    // The prefix line is empty at a checkout's top, so lines are split and not trimmed away.
    const [common = '', top = '', prefix = ''] = stdout.split(/\r?\n/);
    return common === '' || top === '' ? `${folder}: git named no checkout` : { common, top, prefix };
  } catch (error) {
    if (errorCode(error) === 'ENOENT') {
      return 'git is not on PATH';
    }
    if (error instanceof Error && 'killed' in error && error.killed === true) {
      return `git did not answer within ${GIT_ANSWER_MS / 1000}s`;
    }
    const stderr = error instanceof Error && 'stderr' in error ? String(error.stderr) : '';
    const first = stderr.split(/\r?\n/).find((line) => line.trim() !== '');
    return `${folder}: ${first ?? errorMessage(error).split('\n')[0]}`;
  }
}

/**
 * Whether [param asked] is where [param served] sits in another worktree of its repository, as git
 * says. Both ways: a server in a worktree may open the main checkout. Git older than 2.31 lacks the
 * flag and answers unknown.
 */
export async function projectInAnotherWorktree(
  served: string,
  asked: string,
  git = 'git',
): Promise<{ answer: 'yes' | 'no' } | { answer: 'unknown'; why: string }> {
  const [ours, theirs] = await Promise.all([placeInGit(served, git), placeInGit(asked, git)]);
  if (typeof ours === 'string') {
    return { answer: 'unknown', why: ours };
  }
  if (typeof theirs === 'string') {
    return { answer: 'unknown', why: theirs };
  }
  const same =
    isSameDirectory(ours.common, theirs.common) &&
    !isSameDirectory(ours.top, theirs.top) &&
    isSameDirectory(asked, join(theirs.top, ours.prefix));
  return { answer: same ? 'yes' : 'no' };
}
