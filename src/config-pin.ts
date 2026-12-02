import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

/**
 * The gdharness version a project's own MCP config asks for, which is what the client fetches next
 * time it spawns a server. Comparing it with the addon and server versions shows a pin moved in a file
 * the client does not read. Only `.mcp.json` and exact versions: `gdharness@latest` names none.
 */
const PINNED = /(?<![\w@/.-])gdharness@(\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?)\b/g;

/**
 * Every exact gdharness version named in the project's `.mcp.json`. Searched as text, since what
 * names the version differs by client (`args`, `command`, `env`), but parsed first so a non-JSON
 * file gives no answer.
 */
function versionsNamedInConfig(projectPath: string): readonly string[] {
  const config = join(projectPath, '.mcp.json');
  if (!existsSync(config)) {
    return [];
  }
  let text: string;
  try {
    text = readFileSync(config, 'utf8').replace(/^﻿/, '');
    JSON.parse(withoutComments(text));
  } catch {
    return [];
  }
  return [...new Set([...text.matchAll(PINNED)].flatMap((found) => found.slice(1, 2)))];
}

/** JSON as editors write it: `//` and block comments, and a comma before a closing bracket, are dropped. */
function withoutComments(text: string): string {
  return text
    .replace(/"(?:[^"\\]|\\.)*"|\/\/[^\n]*|\/\*[\s\S]*?\*\//g, (match) =>
      match.startsWith('"') ? match : '',
    )
    .replace(/"(?:[^"\\]|\\.)*"|,(\s*[\]}])/g, (match, closing: string | undefined) => closing ?? match);
}

/**
 * What to say when the config names a version this server is not, or null. Naming both, because
 * which is wrong is the user's to decide: a config left behind after an upgrade, or a server
 * running from before the config changed.
 */
export function configDisagrees(projectPath: string, serverVersion: string): string | null {
  const named = versionsNamedInConfig(projectPath);
  const others = named.filter((version) => version !== serverVersion);
  if (others.length === 0) {
    return null;
  }
  return (
    `.mcp.json in this project names gdharness@${others.join(' and gdharness@')}, and this server ` +
    `is ${serverVersion}. Whichever is meant to be right, nothing will change version until the ` +
    'MCP server is reconnected, and a pin kept anywhere else does not reach this file.'
  );
}
