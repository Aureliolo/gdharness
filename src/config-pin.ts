import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

const PINNED = /(?<![\w@/.-])gdharness@(\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?)\b/g;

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

function withoutComments(text: string): string {
  return text
    .replace(/"(?:[^"\\]|\\.)*"|\/\/[^\n]*|\/\*[\s\S]*?\*\//g, (match) =>
      match.startsWith('"') ? match : '',
    )
    .replace(/"(?:[^"\\]|\\.)*"|,(\s*[\]}])/g, (match, closing: string | undefined) => closing ?? match);
}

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
