import { existsSync, readFileSync } from 'node:fs';
import { announcementPath, BRIDGE_KEY_HEADER } from '../../src/bridge-announce.js';
import { get, text } from './json.js';

export function bridgeKeyHeaders(project: string): { headers: Record<string, string> } {
  const path = announcementPath(project);
  if (!existsSync(path)) {
    return { headers: {} };
  }
  const key = text(get(JSON.parse(readFileSync(path, 'utf8')), 'key'));
  return { headers: { [BRIDGE_KEY_HEADER]: key } };
}
