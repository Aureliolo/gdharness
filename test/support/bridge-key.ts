import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { announcementPath, BRIDGE_KEY_HEADER } from '../../src/bridge-announce.js';
import { cacheHome } from '../../src/cache-home.js';
import { get, text } from './json.js';

export function bridgeKeyHeaders(project: string, port?: number): { headers: Record<string, string> } {
  const keys = [keyHeadersIn(announcementPath(project)), port === undefined ? null : portKeyHeaders(port)]
    .map((read) => read?.headers[BRIDGE_KEY_HEADER])
    .filter((key) => key !== undefined);
  return { headers: keys.length === 0 ? {} : { [BRIDGE_KEY_HEADER]: keys.join(', ') } };
}

export function portKeyHeaders(port: number): { headers: Record<string, string> } {
  return keyHeadersIn(join(cacheHome({}), `editor-bridge-${String(port)}.json`));
}

function keyHeadersIn(path: string): { headers: Record<string, string> } {
  if (!existsSync(path)) {
    return { headers: {} };
  }
  const key = text(get(JSON.parse(readFileSync(path, 'utf8')), 'key'));
  return { headers: { [BRIDGE_KEY_HEADER]: key } };
}
