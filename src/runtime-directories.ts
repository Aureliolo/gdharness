import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { envValue } from './launch.js';

/**
 * Where this server announces and looks first. The addon derives the same path in
 * `_announcement_directory` of the runtime autoload, so the two must stay in step.
 */
export function runtimeDirectory(variables: NodeJS.ProcessEnv = process.env): string {
  const explicit = envValue('GDHARNESS_RUNTIME_DIR', variables);
  if (explicit) {
    return explicit;
  }
  const perUser = envValue('XDG_RUNTIME_DIR', variables);
  return join(perUser ?? tmpdir(), 'gdharness');
}

/**
 * The sides do not share an environment: an editor launched without TMP or TEMP puts its games in the
 * Windows directory's Temp. `editor_launch` passes the first down. The rest cover an editor this server
 * did not open.
 */
export function runtimeDirectories(variables: NodeJS.ProcessEnv = process.env): string[] {
  const candidates = [runtimeDirectory(variables)];
  const fallbacks =
    process.platform === 'win32'
      ? [envValue('SystemRoot', variables) ?? envValue('windir', variables) ?? 'C:\\Windows']
      : ['/tmp', '/var/tmp'];
  for (const base of fallbacks) {
    candidates.push(join(base, process.platform === 'win32' ? 'Temp' : '', 'gdharness'));
  }
  return [...new Set(candidates.map((path) => resolve(path)))];
}
