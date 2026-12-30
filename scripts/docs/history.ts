import { runSyncHidden } from '../../src/spawn.js';
import type { Page } from './pages.js';

const SHARED = ['docs/theme/page.html', 'scripts/docs/pages.ts'];

function git(...args: string[]): string {
  return runSyncHidden('git', args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
}

function sourcesOf(page: Page): readonly string[] {
  return page.sources ?? [`docs/${page.source ?? ''}`];
}

export function lastChanged(page: Page): string | undefined {
  try {
    // A shallow clone dates every file by its oldest commit.
    if (git('rev-parse', '--is-shallow-repository') !== 'false') {
      return undefined;
    }
    return git('log', '-1', '--format=%cs', '--', ...sourcesOf(page)) || undefined;
  } catch {
    return undefined;
  }
}

export function changedSince(commit: string, page: Page): boolean {
  return git('diff', '--name-only', commit, 'HEAD', '--', ...sourcesOf(page), ...SHARED) !== '';
}
