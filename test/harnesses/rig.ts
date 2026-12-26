import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import process from 'node:process';
import { launchFor } from '../../src/harness-entry.js';
import type { Harness } from '../../src/harnesses.js';
import { asObject } from '../support/json.js';

export const GIVEN_HOME = process.argv[2];
export const HOME = GIVEN_HOME ?? mkdtempSync(join(tmpdir(), 'gdharness-harness-home-'));

export const LAUNCH = launchFor('9.9.9', '/opt/godot/godot', '/home/you/game', 'npx');

export function project(): string {
  return mkdtempSync(join(tmpdir(), 'gdharness-harness-'));
}

export function read(path: string): Record<string, unknown> {
  return asObject(JSON.parse(readFileSync(path, 'utf8')), path);
}

export function projectFile(harness: Harness, root: string): string {
  const { file } = harness;
  assert.ok(typeof file === 'string', `${harness.id} keeps one file in the project`);
  return join(root, file);
}

export function mcpServers(config: Record<string, unknown>): Record<string, unknown> {
  return asObject(config['mcpServers'], 'mcpServers');
}
