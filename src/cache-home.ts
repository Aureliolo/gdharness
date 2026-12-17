import { homedir } from 'node:os';
import { isAbsolute, join } from 'node:path';
import { envValue } from './launch.js';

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

export function toolHome(
  name: string,
  env: Readonly<Record<string, string | undefined>> = process.env,
): string {
  const runner = env['RUNNER_TEMP'];
  return join(runner === undefined || runner === '' ? join(cacheHome(env), 'tools') : runner, name);
}
