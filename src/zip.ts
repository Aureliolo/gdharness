import { inflateRawSync } from 'node:zlib';

const END_OF_CENTRAL_DIRECTORY = 0x06054b50;
const CENTRAL_FILE_HEADER = 0x02014b50;
const LOCAL_FILE_HEADER = 0x04034b50;
const STORED = 0;
const DEFLATED = 8;
const NEEDS_ZIP64 = 0xffffffff;

function endOfCentralDirectory(zip: Buffer): number {
  const earliest = Math.max(0, zip.length - 22 - 0xffff);

  for (let at = zip.length - 22; at >= earliest; at -= 1) {
    if (zip.readUInt32LE(at) === END_OF_CENTRAL_DIRECTORY) return at;
  }

  throw new Error('Not a zip archive: no end-of-central-directory record.');
}

export interface ZipEntry {
  name: string;
  method: number;
  compressedSize: number;
  uncompressedSize: number;
  localHeader: number;
}

export function* entriesOf(zip: Buffer): Generator<ZipEntry> {
  const eocd = endOfCentralDirectory(zip);
  const count = zip.readUInt16LE(eocd + 10);
  let at = zip.readUInt32LE(eocd + 16);

  for (let seen = 0; seen < count; seen += 1) {
    if (zip.readUInt32LE(at) !== CENTRAL_FILE_HEADER) {
      throw new Error(`Central directory entry ${seen} has no header signature.`);
    }

    const nameLength = zip.readUInt16LE(at + 28);
    const entry: ZipEntry = {
      name: zip.subarray(at + 46, at + 46 + nameLength).toString('utf8'),
      method: zip.readUInt16LE(at + 10),
      compressedSize: zip.readUInt32LE(at + 20),
      uncompressedSize: zip.readUInt32LE(at + 24),
      localHeader: zip.readUInt32LE(at + 42),
    };

    if ([entry.compressedSize, entry.uncompressedSize, entry.localHeader].includes(NEEDS_ZIP64)) {
      throw new Error(`${entry.name} needs zip64, which this reader does not support.`);
    }

    yield entry;
    at += 46 + nameLength + zip.readUInt16LE(at + 30) + zip.readUInt16LE(at + 32);
  }
}

export function contentsOf(zip: Buffer, entry: ZipEntry): Buffer {
  if (zip.readUInt32LE(entry.localHeader) !== LOCAL_FILE_HEADER) {
    throw new Error(`${entry.name} has no local header where the directory says it is.`);
  }

  const start =
    entry.localHeader +
    30 +
    zip.readUInt16LE(entry.localHeader + 26) +
    zip.readUInt16LE(entry.localHeader + 28);
  const compressed = zip.subarray(start, start + entry.compressedSize);

  let contents: Buffer;
  if (entry.method === STORED) {
    contents = compressed;
  } else if (entry.method === DEFLATED) {
    contents = inflateRawSync(compressed, { maxOutputLength: Math.max(1, entry.uncompressedSize) });
  } else {
    throw new Error(`${entry.name} uses compression method ${entry.method}, which is not stored or deflate.`);
  }

  if (contents.length !== entry.uncompressedSize) {
    throw new Error(
      `${entry.name} unpacked to ${contents.length} bytes, not the ${entry.uncompressedSize} promised.`,
    );
  }

  return contents;
}
