import { homedir } from 'node:os';
import { isAbsolute, join } from 'node:path';
import { envValue } from './launch.js';

/**
 * gdharness's folder in the user's cache: `$XDG_CACHE_HOME`, then `%LOCALAPPDATA%` on Windows, then
 * `~/.cache`. The same order on every platform. An empty variable counts as unset, and so does a
 * relative one, since each process would otherwise keep a folder under its own working directory.
 */
export function cacheHome(
  env: Readonly<Record<string, string | undefined>> = process.env,
  platform: NodeJS.Platform = process.platform,
  home: string = homedir(),
): string {
  const set = (name: string): string | undefined => {
    const value = envValue(name, env);
    return value !== undefined && isAbsolute(value) ? value : undefined;
  };
  const local = platform === 'win32' ? set('LOCALAPPDATA') : undefined;
  return join(set('XDG_CACHE_HOME') ?? local ?? join(home, '.cache'), 'gdharness');
}

/**
 * Where a pinned tool the scripts fetch is kept, in a folder named for it and its version: the
 * runner's temporary folder on CI, the cache elsewhere, since a swept temporary folder took a
 * pinned engine from under the sessions pointing GODOT_PATH at it.
 */
export function toolHome(
  name: string,
  env: Readonly<Record<string, string | undefined>> = process.env,
): string {
  const runner = env['RUNNER_TEMP'];
  return join(runner === undefined || runner === '' ? join(cacheHome(env), 'tools') : runner, name);
}
