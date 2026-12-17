import { errorMessage } from './errors.js';

const HEADER_TERMINATOR = '\r\n\r\n';

export const MAX_MESSAGE_BYTES = 32 * 1024 * 1024;

export type Frame =
  | { readonly kind: 'message'; readonly value: unknown; readonly byteLength: number }
  | { readonly kind: 'malformed'; readonly byteLength: number; readonly reason: string };

export class OversizedStreamError extends Error {
  constructor(detail: string) {
    super(`stream exceeded the ${MAX_MESSAGE_BYTES} byte ceiling: ${detail}`);
    this.name = 'OversizedStreamError';
  }
}

export function frame(message: unknown): Buffer {
  const body = Buffer.from(JSON.stringify(message), 'utf8');
  return Buffer.concat([Buffer.from(`Content-Length: ${body.length}${HEADER_TERMINATOR}`, 'ascii'), body]);
}

function announcedLength(header: string, resyncing: boolean): number | null {
  for (const line of header.split('\r\n')) {
    if (resyncing) {
      const found = /content-length[ \t]*:[ \t]*(\d+)[ \t]*$/i.exec(line);
      if (found?.[1] !== undefined) return Number(found[1]);
      continue;
    }
    const separator = line.indexOf(':');
    if (separator === -1) continue;
    if (line.slice(0, separator).trim().toLowerCase() !== 'content-length') continue;
    const value = line.slice(separator + 1).trim();
    if (!/^\d+$/.test(value)) continue;
    return Number(value);
  }
  return null;
}

export class FrameReader {
  private buffer: Buffer = Buffer.alloc(0);
  private resyncing = false;

  push(chunk: Buffer): Frame[] {
    this.buffer = this.buffer.length === 0 ? chunk : Buffer.concat([this.buffer, chunk]);
    const frames: Frame[] = [];

    for (;;) {
      const headerEnd = this.buffer.indexOf(HEADER_TERMINATOR);
      if (headerEnd === -1) {
        if (this.buffer.length > MAX_MESSAGE_BYTES) {
          throw new OversizedStreamError(`${this.buffer.length} bytes buffered without a complete header`);
        }
        break;
      }

      const contentLength = announcedLength(this.buffer.toString('latin1', 0, headerEnd), this.resyncing);
      if (contentLength === null) {
        this.resyncing = true;
        this.buffer = this.buffer.subarray(headerEnd + HEADER_TERMINATOR.length);
        continue;
      }
      if (contentLength > MAX_MESSAGE_BYTES) {
        throw new OversizedStreamError(`a peer announced a ${contentLength} byte message`);
      }

      const bodyStart = headerEnd + HEADER_TERMINATOR.length;
      const bodyEnd = bodyStart + contentLength;
      if (this.buffer.length < bodyEnd) break;

      const body = this.buffer.toString('utf8', bodyStart, bodyEnd);
      this.buffer = this.buffer.subarray(bodyEnd);

      try {
        frames.push({ kind: 'message', value: JSON.parse(body) as unknown, byteLength: contentLength });
        this.resyncing = false;
      } catch (error) {
        this.resyncing = true;
        frames.push({
          kind: 'malformed',
          byteLength: contentLength,
          reason: errorMessage(error),
        });
      }
    }

    return frames;
  }
}
