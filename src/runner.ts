
import { existsSync, realpathSync } from 'node:fs';
import { delimiter, dirname, extname, join, resolve } from 'node:path';
import process from 'node:process';

export type Runner = 'npx' | 'bunx';

export function currentRunner(): Runner {
  // Bun's own types declare versions.bun as always present, which it is not under Node.
  const versions: Readonly<Record<string, string | undefined>> = process.versions;
  return versions['bun'] === undefined ? 'npx' : 'bunx';
}

export function runLine(runner: Runner, version: string, rest = ''): string {
  const flag = runner === 'npx' ? '-y ' : '';
  return `${runner} ${flag}gdharness@${version}${rest === '' ? '' : ` ${rest}`}`;
}

export interface Spawn {
  readonly command: string;
  readonly args: readonly string[];
}

export function spawnFor(runner: Runner, version: string, execPath = givenExecPath()): Spawn {
  const spec = `gdharness@${version}`;
  if (runner !== currentRunner()) {
    return { command: runner, args: runner === 'npx' ? ['-y', spec] : ['--bun', spec] };
  }
  if (runner === 'bunx') {
    return { command: execPath, args: ['x', '--bun', spec] };
  }
  return { command: alongside(execPath, 'npx') ?? 'npx', args: ['-y', spec] };
}

export function givenExecPath(
  argv0 = process.argv0,
  execPath = process.execPath,
  cwd = process.cwd(),
  searched = process.env['PATH'] ?? '',
): string {
  const named = /[\\/]/.test(argv0)
    ? [resolve(cwd, argv0)]
    : searched
        .split(delimiter)
        .filter((directory) => directory !== '')
        .map((directory) => join(directory, argv0));
  const running = realPath(execPath);
  for (const path of named.flatMap(withExtensions)) {
    if (running !== null && realPath(path) === running) {
      return path;
    }
  }
  return execPath;
}

function withExtensions(path: string): string[] {
  return process.platform === 'win32' && extname(path) === '' ? [path, `${path}.exe`, `${path}.cmd`] : [path];
}

function realPath(path: string): string | null {
  try {
    const real = realpathSync.native(path);
    return process.platform === 'win32' ? real.toLowerCase() : real;
  } catch {
    return null;
  }
}

function alongside(execPath: string, name: string): string | undefined {
  const runner = join(dirname(execPath), process.platform === 'win32' ? `${name}.cmd` : name);
  return existsSync(runner) ? runner : undefined;
}
