/**
 * The Content-Length framing of the language server and the debug adapter. Bytes, never strings:
 * Content-Length counts bytes, and a text stream walks off its boundaries at the first accent.
 */

import { errorMessage } from './errors.js';

const HEADER_TERMINATOR = '\r\n\r\n';

/**
 * Ceiling on a message body and on bytes held waiting for a header to end, so a broken peer cannot grow
 * this process unbounded. Real traffic stays in hundreds of kilobytes, so 32 MiB means a broken stream.
 */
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

/**
 * Headers are ASCII, so latin1 keeps byte offsets. A block with no usable Content-Length is skipped,
 * since moving on is the only way to the next message.
 */
function announcedLength(header: string, resyncing: boolean): number | null {
  for (const line of header.split('\r\n')) {
    if (resyncing) {
      // The block starts with the tail of a body that was skipped, so the name is found
      // after whatever that left on the line.
      const found = /content-length[ \t]*:[ \t]*(\d+)[ \t]*$/i.exec(line);
      if (found?.[1] !== undefined) return Number(found[1]);
      continue;
    }
    const separator = line.indexOf(':');
    if (separator === -1) continue;
    if (line.slice(0, separator).trim().toLowerCase() !== 'content-length') continue;
    const value = line.slice(separator + 1).trim();
    if (!/^\d+$/.test(value)) continue;
    // Beyond 2^53 the value is not exact, but it is far over the ceiling, which is all that matters.
    return Number(value);
  }
  return null;
}

export class FrameReader {
  private buffer: Buffer = Buffer.alloc(0);
  private resyncing = false;

  /** Returns the frames the chunk completed. Throws OversizedStreamError past the ceiling, after which the reader is unusable. */
  push(chunk: Buffer): Frame[] {
    this.buffer = this.buffer.length === 0 ? chunk : Buffer.concat([this.buffer, chunk]);
    const frames: Frame[] = [];

    for (;;) {
      const headerEnd = this.buffer.indexOf(HEADER_TERMINATOR);
      if (headerEnd === -1) {
        // The only unbounded wait: a body's size is announced and checked below, but a peer
        // that never ends its header block could stream bytes forever.
        if (this.buffer.length > MAX_MESSAGE_BYTES) {
          throw new OversizedStreamError(`${this.buffer.length} bytes buffered without a complete header`);
        }
        break;
      }

      const contentLength = announcedLength(this.buffer.toString('latin1', 0, headerEnd), this.resyncing);
      if (contentLength === null) {
        // The body that follows is skipped too, by reading the next header block through what
        // it left on the line.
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
        // A body that will not parse is the only symptom of a framing fault, so it is reported. A wrong length
        // leaves body bytes before the next header, which is then read through them.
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
