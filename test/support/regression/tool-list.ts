import assert from 'node:assert/strict';
import { buildToolDefinitions } from '../../../src/tool-definitions.js';
import { get, text } from '../json.js';

/** The description of [argument] of [tool] in the tool list, or of the tool itself without one. */
export function listedText(tool: string, argument?: string): string {
  const listed = buildToolDefinitions().find((entry) => entry.name === tool);
  assert.ok(listed, `${tool} is in the tool list`);
  if (argument === undefined) {
    return listed.description ?? '';
  }
  const schema = get(listed.inputSchema, 'properties', argument);
  assert.ok(schema, `${tool} takes ${argument}`);
  return text(get(schema, 'description'));
}
