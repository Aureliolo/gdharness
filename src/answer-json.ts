type ToolResponseContent =
  { type: 'text'; text: string } | { type: 'image'; data: string; mimeType: string; text?: never };

export type ToolResponse = {
  content: ToolResponseContent[];
  isError?: boolean;
};

const SCALAR = String.raw`(?:-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?|true|false|null)`;
const SCALAR_ARRAY = new RegExp(String.raw`\[\n\s+(${SCALAR}(?:,\n\s+${SCALAR})*)\n\s*\]`, 'g');

export function answerJson(value: unknown): string {
  return JSON.stringify(value, null, 2).replace(
    SCALAR_ARRAY,
    (_whole, items: string) => `[${items.split(/,\n\s+/).join(', ')}]`,
  );
}
