import { existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Refusal } from './errors.js';
import { mergeGodotText } from './scene-merge.js';
import { ownLine } from './server-version.js';
import { spawnSyncHidden } from './spawn.js';

const SECTION = 'merge.gdharness';

const ATTRIBUTES = ['*.tscn', '*.tres', 'project.godot'].map((pattern) => `${pattern} merge=gdharness`);

function utf8(path: string): string | null {
  const bytes = readFileSync(path);
  const text = bytes.toString('utf8');
  return Buffer.from(text, 'utf8').equals(bytes) && !text.includes('\0') ? text : null;
}

function mergedByMeaning(
  files: readonly [string, string, string],
  markerSize: number,
  path: string,
): number | null {
  const [base, ours, theirs] = files.map(utf8);
  if (typeof base !== 'string' || typeof ours !== 'string' || typeof theirs !== 'string') {
    return null;
  }
  const merged = mergeGodotText(base, ours, theirs, path, markerSize);
  if (merged === null) {
    return null;
  }
  writeFileSync(files[1], merged.text);
  return merged.conflicts === 0 ? 0 : 1;
}

/** Git's merge driver: the result goes into ours, and a non-zero exit is a conflict. */
export function runMergeDriver(args: readonly string[]): number {
  const [base = '', ours = '', theirs = '', size = '7', path = ''] = args;
  const markerSize = Number(size) || 7;
  try {
    const merged = mergedByMeaning([base, ours, theirs], markerSize, path);
    if (merged !== null) {
      return merged;
    }
  } catch (error) {
    // Git keeps ours unmarked when a driver dies, so anything unforeseen is git's text merge too.
    console.error(`gdharness: merging ${path} as text: ${String(error)}`);
  }
  const text = spawnSyncHidden(
    'git',
    [
      'merge-file',
      `--marker-size=${markerSize}`,
      '-L',
      'ours',
      '-L',
      'base',
      '-L',
      'theirs',
      ours,
      base,
      theirs,
    ],
    { stdio: 'inherit' },
  );
  return text.status ?? 1;
}

function git(projectPath: string, args: readonly string[]): { ok: boolean; out: string } {
  const ran = spawnSyncHidden('git', [...args], { cwd: projectPath, encoding: 'utf8' });
  return { ok: ran.status === 0, out: ran.stdout };
}

function quoted(path: string): string {
  return `'${path.replaceAll('\\', '/').replaceAll("'", "'\\''")}'`;
}

function driverCommand(): string {
  const node = quoted(process.execPath);
  const cli = quoted(join(dirname(fileURLToPath(import.meta.url)), 'cli.js'));
  // Git runs this through a shell. A gdharness that has since moved leaves git's own merge.
  return `if [ -f ${cli} ] && [ -x ${node} ]; then ${node} ${cli} merge-driver %O %A %B %L %P; else git merge-file --marker-size=%L -L ours -L base -L theirs %A %O %B; fi`;
}

export function requireRepository(projectPath: string): void {
  if (!git(projectPath, ['rev-parse', '--show-toplevel']).ok) {
    throw new Refusal(
      `${projectPath} is not in a git repository, so there is no git to give a merge driver. Run  git init  there, then  ${ownLine(`setup "${projectPath}" --merge`)}.`,
    );
  }
}

function writeConfig(projectPath: string): void {
  git(projectPath, ['config', `${SECTION}.name`, 'gdharness merge of Godot scenes and settings']);
  if (!git(projectPath, ['config', `${SECTION}.driver`, driverCommand()]).ok) {
    throw new Refusal(
      `git config could not be written in ${projectPath}. Run  git config --list  there to see why.`,
    );
  }
}

function attributeLines(projectPath: string): { file: string; text: string; lines: string[] } {
  const file = join(projectPath, '.gitattributes');
  const text = existsSync(file) ? readFileSync(file, 'utf8') : '';
  return { file, text, lines: text.split(/(?<=\n)/).filter((line) => line !== '') };
}

export function installMergeDriver(projectPath: string): void {
  requireRepository(projectPath);
  writeConfig(projectPath);
  const { file, text, lines } = attributeLines(projectPath);
  const missing = ATTRIBUTES.filter((wanted) => !lines.some((line) => line.trim() === wanted));
  if (missing.length === 0) {
    return;
  }
  const eol = text.includes('\r\n') ? '\r\n' : '\n';
  const gap = text === '' || text.endsWith('\n') ? '' : eol;
  writeFileSync(file, `${text}${gap}${missing.map((line) => line + eol).join('')}`);
}

export function previewMergeDriver(projectPath: string): string[] {
  const { lines } = attributeLines(projectPath);
  const missing = ATTRIBUTES.filter((wanted) => !lines.some((line) => line.trim() === wanted));
  return [
    `set ${SECTION}.driver in git config: ${driverCommand()}`,
    ...missing.map((line) => `add to .gitattributes: ${line}`),
  ];
}

/** Points an installed driver at this gdharness. */
export function refreshMergeDriver(projectPath: string): boolean {
  if (!git(projectPath, ['config', '--local', '--get', `${SECTION}.driver`]).ok) {
    return false;
  }
  writeConfig(projectPath);
  return true;
}

export function removeMergeDriver(projectPath: string): boolean {
  const { file, lines } = attributeLines(projectPath);
  const kept = lines.filter((line) => !ATTRIBUTES.includes(line.trim()));
  if (kept.length === lines.length) {
    return false;
  }
  if (kept.length === 0) {
    rmSync(file);
  } else {
    writeFileSync(file, kept.join(''));
  }
  // Another project of the same repository may still name the driver.
  const elsewhere = git(projectPath, [
    'grep',
    '--untracked',
    '-q',
    'merge=gdharness',
    '--',
    ':(top,glob)**/.gitattributes',
  ]);
  if (!elsewhere.ok) {
    git(projectPath, ['config', '--remove-section', SECTION]);
  }
  return true;
}
