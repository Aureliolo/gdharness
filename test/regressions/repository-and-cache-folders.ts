import assert from 'node:assert/strict';
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { dirname, join, sep } from 'node:path';
import { cacheHome, toolHome } from '../../src/cache-home.js';
import { mainCheckoutOf, worktreeCheckoutsOf } from '../../src/checkouts.js';
import { repositoryNameOf } from '../../src/repository.js';
import { spawnSyncHidden } from '../../src/spawn.js';
import { cacheFile } from '../../src/update-check.js';
import { sweep } from '../support/sweep.js';

export function testARepositoryIsNamedByTheFolderHoldingItsSharedGitFolder(): void {
  const root = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-repository-'));
  try {
    const plain = join(root, 'plain-game');
    mkdirSync(join(plain, '.git'), { recursive: true });
    mkdirSync(join(plain, 'client', 'game', 'scenes'), { recursive: true });
    assert.equal(repositoryNameOf(plain), 'plain-game', 'a plain repository has its folder name');
    assert.equal(
      repositoryNameOf(join(plain, 'client', 'game')),
      'plain-game',
      'a project nested below the root has its repository name',
    );

    const entry = join(root, 'main-game', '.git', 'worktrees', 'branch');
    mkdirSync(entry, { recursive: true });
    writeFileSync(join(entry, 'commondir'), '../..\n');
    const absolute = join(root, 'trees', 'absolute');
    mkdirSync(join(absolute, 'game'), { recursive: true });
    writeFileSync(join(absolute, '.git'), `gitdir: ${entry.replaceAll('\\', '/')}\n`);
    assert.equal(repositoryNameOf(join(absolute, 'game')), 'main-game', 'a worktree with an absolute gitdir');
    const relatively = join(root, 'trees', 'relative');
    mkdirSync(relatively, { recursive: true });
    writeFileSync(join(relatively, '.git'), 'gitdir: ../../main-game/.git/worktrees/branch\n');
    assert.equal(repositoryNameOf(relatively), 'main-game', 'a worktree with a relative gitdir');

    const broken = join(root, 'broken');
    mkdirSync(broken, { recursive: true });
    writeFileSync(join(broken, '.git'), 'not a pointer\n');
    assert.equal(repositoryNameOf(broken), null, 'a .git file that points nowhere names none');

    const loose = join(root, 'loose', 'project');
    mkdirSync(loose, { recursive: true });
    assert.equal(repositoryNameOf(loose), null, 'a project in no repository has none');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

export function testARepositoryIsNamedFromItsRealPathAndNeverForABareOne(): void {
  const root = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-repository-real-'));
  try {
    const plain = join(root, 'plain-game');
    mkdirSync(join(plain, '.git'), { recursive: true });
    mkdirSync(join(plain, 'game'), { recursive: true });
    const linked = join(root, 'linked');
    symlinkSync(plain, linked, 'junction');
    assert.equal(repositoryNameOf(join(linked, 'game')), 'plain-game', 'a link is followed to the real name');
    if (process.platform === 'win32') {
      assert.equal(
        repositoryNameOf(join(plain, 'game').toUpperCase()),
        'plain-game',
        'and another letter case of the path reaches the same name',
      );
    }

    const bare = join(root, 'bare.git');
    const entry = join(bare, 'worktrees', 'branch');
    mkdirSync(entry, { recursive: true });
    writeFileSync(join(entry, 'commondir'), '../..\n');
    const tree = join(root, 'bare-tree');
    mkdirSync(join(tree, 'game'), { recursive: true });
    writeFileSync(join(tree, '.git'), `gitdir: ${entry.replaceAll('\\', '/')}\n`);
    assert.equal(repositoryNameOf(join(tree, 'game')), null, 'a bare repository names none');
    const layout = join(root, 'layout');
    const hidden = join(layout, '.bare', 'worktrees', 'main');
    mkdirSync(hidden, { recursive: true });
    writeFileSync(join(hidden, 'commondir'), '../..\n');
    mkdirSync(join(layout, 'main', 'game'), { recursive: true });
    writeFileSync(join(layout, 'main', '.git'), 'gitdir: ../.bare/worktrees/main\n');
    assert.equal(repositoryNameOf(join(layout, 'main', 'game')), null, 'nor does the .bare layout');

    const separate = join(root, 'Sep', '.git');
    mkdirSync(separate, { recursive: true });
    mkdirSync(join(root, 'sep-checkout', 'game'), { recursive: true });
    writeFileSync(join(root, 'sep-checkout', '.git'), `gitdir: ${separate.replaceAll('\\', '/')}\n`);
    assert.equal(
      repositoryNameOf(join(root, 'sep-checkout', 'game')),
      'Sep',
      'a separate git folder named .git names the folder holding it',
    );
    assert.equal(
      mainCheckoutOf(join(root, 'sep-checkout', 'game')),
      null,
      'and is no worktree of a main checkout',
    );
    const other = join(root, 'Other.git');
    mkdirSync(other, { recursive: true });
    mkdirSync(join(root, 'other-checkout'), { recursive: true });
    writeFileSync(join(root, 'other-checkout', '.git'), `gitdir: ${other.replaceAll('\\', '/')}\n`);
    assert.equal(repositoryNameOf(join(root, 'other-checkout')), null, 'one not named .git names none');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

export function testAnUnreadableWorktreeGitFileListsNoWorktrees(): void {
  const root = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-repository-unreadable-'));
  const marker = join(root, 'tree', '.git');
  const denied = process.platform === 'win32' ? [`${process.env['USERNAME'] ?? ''}:(R)`] : [];
  try {
    const entry = join(root, 'main-game', '.git', 'worktrees', 'branch');
    mkdirSync(entry, { recursive: true });
    writeFileSync(join(entry, 'commondir'), '../..\n');
    mkdirSync(join(root, 'tree', 'game'), { recursive: true });
    writeFileSync(marker, `gitdir: ${entry.replaceAll('\\', '/')}\n`);
    if (process.platform === 'win32') {
      spawnSyncHidden('icacls', [marker, '/deny', ...denied]);
    } else {
      chmodSync(marker, 0);
    }
    assert.throws(
      () => readFileSync(marker),
      /EPERM|EACCES/,
      'the file is made unreadable, or this proves nothing',
    );
    assert.deepEqual(worktreeCheckoutsOf(join(root, 'tree', 'game')), [], 'it answers an empty list');
    assert.equal(repositoryNameOf(join(root, 'tree', 'game')), null, 'and names no repository');
  } finally {
    if (process.platform === 'win32') {
      spawnSyncHidden('icacls', [marker, '/remove:d', ...denied.map((one) => one.split(':')[0] ?? '')]);
    } else {
      chmodSync(marker, 0o644);
    }
    rmSync(root, { recursive: true, force: true });
  }
}

export function testPinnedToolsInstallOutsideTheTemporaryFolder(): void {
  const cache = join(sep, 'cache');
  const local = join(sep, 'local');
  const runner = join(sep, 'runner');
  const cases: [string, NodeJS.ProcessEnv, string][] = [
    ['the cache home', { XDG_CACHE_HOME: cache, LOCALAPPDATA: local, TEMP: runner }, cache],
    ["the runner's own folder on CI", { RUNNER_TEMP: runner, XDG_CACHE_HOME: cache }, runner],
    ['an empty runner folder counted unset', { RUNNER_TEMP: '', XDG_CACHE_HOME: cache }, cache],
  ];
  for (const [said, env, root] of cases) {
    const expected = root === runner ? join(runner, 'godot-x') : join(root, 'gdharness', 'tools', 'godot-x');
    assert.equal(toolHome('godot-x', env), expected, said);
  }
  const fallback = toolHome('godot-x', { XDG_CACHE_HOME: '', LOCALAPPDATA: local });
  assert.equal(
    fallback,
    process.platform === 'win32'
      ? join(local, 'gdharness', 'tools', 'godot-x')
      : join(homedir(), '.cache', 'gdharness', 'tools', 'godot-x'),
    'an empty cache home falls back',
  );
}

export function testEveryToolFindsOneCacheFolderAndIgnoresARelativeVariable(): void {
  const absolute = join(sep, 'xdg');
  const local = join(sep, 'local');
  const win = cacheHome({ XDG_CACHE_HOME: absolute, LOCALAPPDATA: local }, 'win32', join(sep, 'home'));
  assert.equal(win, join(absolute, 'gdharness'), 'the cache variable wins on Windows too');
  for (const [said, value] of [
    ['a relative path', 'relative'],
    ['a space', ' '],
    ['an empty variable', ''],
  ] as const) {
    assert.equal(
      cacheHome({ XDG_CACHE_HOME: value }, 'linux', join(sep, 'home')),
      join(sep, 'home', '.cache', 'gdharness'),
      `${said} is not a folder`,
    );
  }
  const base = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-cache-home-'));
  try {
    const environment = { HOME: base, XDG_CACHE_HOME: base, LOCALAPPDATA: join(base, 'local') };
    assert.equal(
      dirname(cacheFile(environment)),
      cacheHome(environment),
      'the update check keeps its answer in that folder',
    );
  } finally {
    sweep(base);
  }
}
