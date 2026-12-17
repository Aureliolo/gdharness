interface JsonRpcError {
  code: number;
  message: string;
  data?: unknown;
}

export interface JsonRpcMessage {
  jsonrpc?: string;
  id?: number | string | null;
  method?: string;
  params?: unknown;
  result?: unknown;
  error?: JsonRpcError;
}

export interface ToolContentBlock {
  type: string;
  text?: string;
  data?: string;
  mimeType?: string;
}

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}

function isContentBlock(value: unknown): value is ToolContentBlock {
  return (
    isRecord(value) &&
    typeof value['type'] === 'string' &&
    ['text', 'data', 'mimeType'].every((key) => value[key] === undefined || typeof value[key] === 'string')
  );
}

export function contentOf(response: JsonRpcMessage | null | undefined): ToolContentBlock[] | null {
  const result = response?.result;
  if (!isRecord(result)) return null;
  const content: unknown = result['content'];
  if (!Array.isArray(content)) return null;
  return content.map((block: unknown) => {
    if (!isContentBlock(block)) {
      throw new Error(`a tool result's content block is not one: ${JSON.stringify(block)}`);
    }
    return block;
  });
}

export function parseJsonLines(data: string): JsonRpcMessage[] {
  const messages: JsonRpcMessage[] = [];
  for (const raw of data.split('\n')) {
    const line = raw.trim();
    if (!line) continue;
    try {
      const parsed: unknown = JSON.parse(line);
      if (isRecord(parsed)) messages.push(parsed);
    } catch {
      // A partial line.
    }
  }
  return messages;
}

export function textOf(response: JsonRpcMessage | null | undefined): string | null {
  const content = contentOf(response);
  if (content === null) return null;
  const text = content
    .filter((chunk) => !isFeedbackBlock(chunk) && slotWaitOf(chunk) === null)
    .map((chunk) => chunk.text ?? '')
    .join('');
  return text || null;
}

export function isFeedbackBlock(chunk: ToolContentBlock): boolean {
  return soleKeyOf(chunk, 'gdharness_feedback') !== null;
}

export function slotWaitOf(chunk: ToolContentBlock): unknown {
  return soleKeyOf(chunk, 'engine_slot_wait');
}

function soleKeyOf(chunk: ToolContentBlock, key: string): unknown {
  try {
    const parsed: unknown = JSON.parse(chunk.text ?? '');
    return isRecord(parsed) && Object.keys(parsed).length === 1 && key in parsed ? parsed[key] : null;
  } catch {
    return null;
  }
}

export function parseTextContent(response: JsonRpcMessage | null | undefined): unknown {
  const answer = contentOf(response)?.[0]?.text;
  if (answer === undefined || answer === '') return null;
  try {
    return JSON.parse(answer) as unknown;
  } catch {
    return null;
  }
}
