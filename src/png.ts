import { deflateSync, inflateSync } from 'node:zlib';

export interface Bitmap {
  readonly width: number;
  readonly height: number;
  readonly rgba: Buffer;
}

const SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const CHANNELS: Readonly<Record<number, number>> = { 0: 1, 2: 3, 4: 2, 6: 4 };

export function decodePng(png: Buffer): Bitmap {
  const { width, height, channels } = header(png);
  const stride = width * channels;
  const lines = unfilter(inflateSync(imageData(png)), { height, stride, channels });
  return { width, height, rgba: fourChannels(lines, width * height, channels) };
}

function header(png: Buffer): { width: number; height: number; channels: number } {
  if (png.length < 33 || !png.subarray(0, 8).equals(SIGNATURE)) {
    throw new Error('it is not a PNG');
  }
  const channels = CHANNELS[png[25] ?? -1];
  if (png[24] !== 8 || channels === undefined || png[28] !== 0) {
    throw new Error('only 8-bit greyscale, RGB or RGBA PNGs without interlacing are read');
  }
  return { width: png.readUInt32BE(16), height: png.readUInt32BE(20), channels };
}

function fourChannels(lines: Buffer, count: number, channels: number): Buffer {
  const grey = channels < 3;
  const opaque = channels === 1 || channels === 3;
  const rgba = Buffer.alloc(count * 4, 255);
  for (let pixel = 0; pixel < count; pixel += 1) {
    const from = pixel * channels;
    rgba[pixel * 4] = lines[from] ?? 0;
    rgba[pixel * 4 + 1] = lines[grey ? from : from + 1] ?? 0;
    rgba[pixel * 4 + 2] = lines[grey ? from : from + 2] ?? 0;
    if (!opaque) {
      rgba[pixel * 4 + 3] = lines[from + channels - 1] ?? 0;
    }
  }
  return rgba;
}

export function encodePng({ width, height, rgba }: Bitmap): Buffer {
  const stride = width * 4;
  const raw = Buffer.alloc(height * (stride + 1));
  for (let y = 0; y < height; y += 1) {
    rgba.copy(raw, y * (stride + 1) + 1, y * stride, (y + 1) * stride);
  }
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr.writeUInt8(8, 8);
  ihdr.writeUInt8(6, 9);
  return Buffer.concat([
    SIGNATURE,
    chunk('IHDR', ihdr),
    chunk('IDAT', deflateSync(raw)),
    chunk('IEND', Buffer.alloc(0)),
  ]);
}

function imageData(png: Buffer): Buffer {
  const parts: Buffer[] = [];
  for (let at = 8; at + 8 <= png.length; ) {
    const length = png.readUInt32BE(at);
    if (png.toString('ascii', at + 4, at + 8) === 'IDAT') {
      parts.push(png.subarray(at + 8, at + 8 + length));
    }
    at += 12 + length;
  }
  return Buffer.concat(parts);
}

function unfilter(raw: Buffer, shape: { height: number; stride: number; channels: number }): Buffer {
  const { height, stride, channels } = shape;
  if (raw.length < height * (stride + 1)) {
    throw new Error('its picture data is cut short');
  }
  const pixels = Buffer.alloc(height * stride);
  for (let y = 0; y < height; y += 1) {
    const filter = raw[y * (stride + 1)] ?? 0;
    for (let x = 0; x < stride; x += 1) {
      const at = y * stride + x;
      pixels[at] = (raw[y * (stride + 1) + 1 + x] ?? 0) + predicted(filter, pixels, at, { stride, channels });
    }
  }
  return pixels;
}

function predicted(
  filter: number,
  pixels: Buffer,
  at: number,
  { stride, channels }: { stride: number; channels: number },
): number {
  const startsLine = at % stride < channels;
  const left = startsLine ? 0 : (pixels[at - channels] ?? 0);
  const up = at < stride ? 0 : (pixels[at - stride] ?? 0);
  const corner = startsLine || at < stride ? 0 : (pixels[at - stride - channels] ?? 0);
  switch (filter) {
    case 1:
      return left;
    case 2:
      return up;
    case 3:
      return (left + up) >> 1;
    case 4: {
      const guess = left + up - corner;
      const toLeft = Math.abs(guess - left);
      const toUp = Math.abs(guess - up);
      const toCorner = Math.abs(guess - corner);
      if (toLeft <= toUp && toLeft <= toCorner) {
        return left;
      }
      return toUp <= toCorner ? up : corner;
    }
    default:
      return 0;
  }
}

function chunk(type: string, body: Buffer): Buffer {
  const length = Buffer.alloc(4);
  length.writeUInt32BE(body.length);
  const named = Buffer.concat([Buffer.from(type, 'ascii'), body]);
  const check = Buffer.alloc(4);
  check.writeUInt32BE(crc32(named));
  return Buffer.concat([length, named, check]);
}

function crc32(bytes: Buffer): number {
  let value = 0xffffffff;
  for (const byte of bytes) {
    value ^= byte;
    for (let bit = 0; bit < 8; bit += 1) {
      value = value & 1 ? (value >>> 1) ^ 0xedb88320 : value >>> 1;
    }
  }
  return (value ^ 0xffffffff) >>> 0;
}
