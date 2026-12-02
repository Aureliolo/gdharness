/**
 * How a tool answer is written as JSON: indented for reading, with every array of numbers or
 * booleans kept on one line, since one value to a line spends more tokens on layout than on the
 * numbers. Objects and strings stay one to a line.
 */

/**
 * One block of a tool result. `text` carries JSON or prose, and `data` plus `mimeType` a base64
 * payload such as a screenshot. An image declares `text` as absent so reading the first block's text
 * needs no narrowing.
 */
type ToolResponseContent =
  | { type: 'text'; text: string }
  | { type: 'image'; data: string; mimeType: string; text?: never };

/**
 * What every tool handler returns. `isError` marks a handled failure. A type, not an interface, to
 * satisfy the SDK's indexed result type. No `structuredContent`: Claude Code hands the model that
 * field alone, so the prose and notices would go unread.
 */
export type ToolResponse = {
  content: ToolResponseContent[];
  isError?: boolean;
};

const SCALAR = String.raw`(?:-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?|true|false|null)`;
const SCALAR_ARRAY = new RegExp(String.raw`\[\n\s+(${SCALAR}(?:,\n\s+${SCALAR})*)\n\s*\]`, 'g');

export function answerJson(value: unknown): string {
  // Safe on the text, because JSON escapes a newline inside a string: every newline here is layout.
  return JSON.stringify(value, null, 2).replace(
    SCALAR_ARRAY,
    (_whole, items: string) => `[${items.split(/,\n\s+/).join(', ')}]`,
  );
}
