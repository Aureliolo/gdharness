import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, extname, join } from 'node:path';
import { errorMessage } from '../errors.js';
import { noteWrite } from '../recording.js';
import { contentsOf, entriesOf } from '../zip.js';
import { AssetError, download } from './download.js';
import { type AssetKind, type Found, type Located, SOURCES } from './sources.js';

const DOWNLOAD_TIMEOUT_MS = 300_000;
const MOST_ASSET_BYTES = 256 << 20;
const LICENCE = 'CC0 1.0 (https://creativecommons.org/publicdomain/zero/1.0/)';
const KEPT = new Set(
  '.png .jpg .jpeg .webp .exr .hdr .tga .bmp .svg .wav .ogg .mp3 .gltf .glb .bin .obj .mtl .fbx .dae .txt .md'.split(
    ' ',
  ),
);

export interface AssetSearch {
  readonly found: Found[];
  readonly licence: string;
  readonly from: string;
  readonly unreachable?: string[];
}

export async function searchAssets(
  query: string,
  kind: AssetKind | undefined,
  most: number,
): Promise<AssetSearch> {
  const words = query
    .toLowerCase()
    .split(/[\s,]+/)
    .filter((word) => word !== '');
  const asked = await Promise.allSettled(SOURCES.map((source) => source.search(words, kind, most)));
  const unreachable = asked.flatMap((one) => (one.status === 'rejected' ? [errorMessage(one.reason)] : []));
  if (unreachable.length === SOURCES.length) {
    throw new AssetError(unreachable.join(' '), ['Ask again with a network']);
  }
  return {
    found: asked.flatMap((one) => (one.status === 'fulfilled' ? one.value : [])),
    licence: LICENCE,
    from: SOURCES.map((source) => source.title).join(' and '),
    ...(unreachable.length > 0 ? { unreachable } : {}),
  };
}

interface Unpacked {
  readonly path: string;
  readonly contents: Buffer;
}

// A colon is a drive or a stream on Windows, which also drops a trailing dot or space.
function leaves(path: string): boolean {
  return path.split(/[\\/]/).some((step) => step === '' || step.includes(':') || /[. ]$/.test(step));
}

function kept(path: string): boolean {
  return KEPT.has(extname(path).toLowerCase()) && !path.split(/[\\/]/).some((step) => step.startsWith('.'));
}

function checked(path: string): string {
  if (path.includes('\0') || leaves(path)) {
    throw new AssetError(`The download names a file ${JSON.stringify(path)}, which would leave its folder.`, [
      'Take another asset: nothing of this one was written',
    ]);
  }
  return path;
}

function unzipped(name: string, zip: Buffer): { files: Unpacked[]; dropped: string[] } {
  const files: Unpacked[] = [];
  const dropped: string[] = [];
  let left = MOST_ASSET_BYTES;
  for (const entry of entriesOf(zip)) {
    if (entry.name.endsWith('/')) {
      continue;
    }
    if (!kept(checked(entry.name))) {
      dropped.push(entry.name);
      continue;
    }
    left -= entry.uncompressedSize;
    if (left < 0) {
      throw new AssetError(`${name} unpacks to more than ${String(MOST_ASSET_BYTES >> 20)} MiB.`, [
        'Take a smaller resolution',
      ]);
    }
    files.push({ path: entry.name, contents: contentsOf(zip, entry) });
  }
  return { files, dropped };
}

async function fetched(located: Located): Promise<{ files: Unpacked[]; dropped: string[] }> {
  const files: Unpacked[] = [];
  const dropped: string[] = [];
  let left = MOST_ASSET_BYTES;
  for (const remote of located.files) {
    const zipped = extname(remote.path).toLowerCase() === '.zip';
    if (!zipped && !kept(checked(remote.path))) {
      dropped.push(remote.path);
      continue;
    }
    const body = await download(remote.url, left, DOWNLOAD_TIMEOUT_MS);
    left -= body.length;
    if (zipped) {
      const inside = unzipped(located.name, body);
      files.push(...inside.files);
      dropped.push(...inside.dropped);
    } else {
      files.push({ path: remote.path, contents: body });
    }
  }
  return { files, dropped };
}

export interface FetchedAsset {
  readonly files: string[];
  readonly source: string;
  readonly page: string;
  readonly licence: string;
  readonly dropped: string[];
}

export function assetNamed(asset: string): { source: (typeof SOURCES)[number]; id: string } {
  const [, from, id] = /^([a-z]+)\/([A-Za-z0-9_-]+)$/.exec(asset) ?? [];
  const source = SOURCES.find((one) => one.id === from);
  if (source === undefined || id === undefined) {
    throw new AssetError(`asset must be as search_assets answers it, not ${JSON.stringify(asset)}.`, [
      `Pass it as ${SOURCES.map((one) => `${one.id}/<id>`).join(' or ')}`,
    ]);
  }
  return { source, id };
}

/** Writes into a folder that must not exist yet, and answers the files relative to it. */
export async function fetchAsset(asset: string, resolution: string, folder: string): Promise<FetchedAsset> {
  const { source, id } = assetNamed(asset);
  const located = await source.locate(id, resolution);
  const { files, dropped } = await fetched(located);
  const note = [`${located.name} from ${located.source}`, located.page, `Licence: ${LICENCE}`, ''].join('\n');
  mkdirSync(dirname(folder), { recursive: true });
  mkdirSync(folder);
  try {
    for (const { path, contents } of [...files, { path: 'SOURCE.txt', contents: Buffer.from(note) }]) {
      const target = join(folder, path);
      mkdirSync(dirname(target), { recursive: true });
      noteWrite(target);
      writeFileSync(target, contents);
    }
  } catch (error) {
    rmSync(folder, { recursive: true, force: true });
    throw new AssetError(`${asset} could not be written: ${errorMessage(error)}.`, [
      'Name another folder with into',
    ]);
  }
  return {
    files: [...files.map(({ path }) => path.replaceAll('\\', '/')), 'SOURCE.txt'],
    source: located.source,
    page: located.page,
    licence: LICENCE,
    dropped,
  };
}
