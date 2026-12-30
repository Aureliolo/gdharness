#!/usr/bin/env bun
import process from 'node:process';
import { spawnSyncHidden } from '../src/spawn.js';

// The files scripts/bump-version.ts writes.
const BUMPED = [
  'package.json',
  'server.json',
  'README.md',
  'plugins/gdharness/.claude-plugin/plugin.json',
  'plugins/gdharness/hooks/hooks.json',
];

type Read = (file: string) => string;

function versionIn(manifest: string): string {
  const parsed: unknown = JSON.parse(manifest);
  if (
    typeof parsed === 'object' &&
    parsed !== null &&
    'version' in parsed &&
    typeof parsed.version === 'string'
  ) {
    return parsed.version;
  }
  throw new Error('package.json has no version.');
}

export function onlyTheVersionChanged(changed: readonly string[], before: Read, after: Read): boolean {
  if (!changed.includes('package.json') || !changed.every((file) => BUMPED.includes(file))) return false;
  const from = versionIn(before('package.json'));
  const to = versionIn(after('package.json'));
  return BUMPED.every((file) => before(file).replaceAll(from, () => to) === after(file));
}

function git(...args: string[]): string {
  const ran = spawnSyncHidden('git', args, { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
  if (ran.status !== 0) throw new Error(`git ${args.join(' ')} failed: ${ran.stderr}`);
  return ran.stdout;
}

if (import.meta.main) {
  const [base = 'HEAD^1', head = 'HEAD'] = process.argv.slice(2);
  const changed = git('diff', '--name-only', '--no-renames', base, head).split('\n').filter(Boolean);
  const read =
    (ref: string): Read =>
    (file) =>
      git('show', `${ref}:${file}`);
  const release = onlyTheVersionChanged(changed, read(base), read(head));
  console.log(`Nothing but the version changed: ${release}`);
  process.exitCode = release ? 0 : 1;
}
