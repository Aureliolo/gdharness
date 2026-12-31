type ToolResponseContent =
  { type: 'text'; text: string } | { type: 'image'; data: string; mimeType: string; text?: never };

export type ToolResponse = {
  content: ToolResponseContent[];
  isError?: boolean;
};

export function answerJson(value: unknown): string {
  return JSON.stringify(value);
}
