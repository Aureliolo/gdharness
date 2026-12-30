import { isRecord } from '../records.js';
import { AssetError, download } from './download.js';

export const ASSET_KINDS = ['texture', 'hdri', 'model'] as const;
export type AssetKind = (typeof ASSET_KINDS)[number];
export const ASSET_RESOLUTIONS = ['1k', '2k', '4k', '8k'] as const;

const API_TIMEOUT_MS = 30_000;
const MOST_API_BYTES = 16 << 20;

export interface Found {
  readonly asset: string;
  readonly name: string;
  readonly kind: AssetKind;
  readonly page: string;
}

interface Remote {
  readonly url: string;
  readonly path: string;
}

export interface Located {
  readonly name: string;
  readonly source: string;
  readonly page: string;
  readonly files: readonly Remote[];
}

export interface Source {
  readonly id: string;
  readonly title: string;
  search(words: readonly string[], kind: AssetKind | undefined, most: number): Promise<Found[]>;
  locate(id: string, resolution: string): Promise<Located>;
}

async function ask(url: string): Promise<Record<string, unknown>> {
  const body = await download(url, MOST_API_BYTES, API_TIMEOUT_MS);
  let answer: unknown;
  try {
    answer = JSON.parse(body.toString('utf8'));
  } catch {
    answer = undefined;
  }
  if (!isRecord(answer)) {
    throw new AssetError(`${new URL(url).host} answered something other than the JSON its API gives.`, [
      'Ask again later',
    ]);
  }
  return answer;
}

function record(value: unknown): Record<string, unknown> {
  return isRecord(value) ? value : {};
}

function text(value: unknown): string {
  return typeof value === 'string' ? value : '';
}

function unknownAsset(asset: string): AssetError {
  return new AssetError(`There is no asset ${asset}.`, [
    'Take asset as project_import search_assets answers it',
  ]);
}

function noResolution(asset: string, resolution: string, offered: readonly string[]): AssetError {
  return new AssetError(`${asset} has no ${resolution} download.`, [
    offered.length > 0
      ? `Pass resolution as one of ${offered.join(', ')}`
      : 'Take another asset from search_assets, since this one has no file a project can use',
  ]);
}

const POLY_API = 'https://api.polyhaven.com';
const POLY_KINDS: readonly AssetKind[] = ['hdri', 'texture', 'model'];
const POLY_TYPES: Readonly<Record<AssetKind, string>> = {
  hdri: 'hdris',
  texture: 'textures',
  model: 'models',
};

function polyRemote(entry: unknown, path?: string): Remote {
  const url = text(record(entry)['url']);
  return { url, path: path ?? decodeURIComponent(url.slice(url.lastIndexOf('/') + 1)) };
}

const polyHaven: Source = {
  id: 'polyhaven',
  title: 'Poly Haven',
  async search(words, kind, most) {
    const assets = await ask(`${POLY_API}/assets${kind === undefined ? '' : `?t=${POLY_TYPES[kind]}`}`);
    return Object.entries(assets)
      .map(([id, value]) => ({ id, value: record(value) }))
      .filter(({ id, value }) => {
        const said = JSON.stringify([id, value['name'], value['tags'], value['categories']]).toLowerCase();
        return words.every((word) => said.includes(word));
      })
      .toSorted((a, b) => Number(b.value['download_count']) - Number(a.value['download_count']))
      .slice(0, most)
      .map(({ id, value }) => ({
        asset: `polyhaven/${id}`,
        name: text(value['name']),
        kind: POLY_KINDS[Number(value['type'])] ?? 'texture',
        page: `https://polyhaven.com/a/${id}`,
      }));
  },
  async locate(id, resolution) {
    const asset = `polyhaven/${id}`;
    let info: Record<string, unknown>;
    let files: Record<string, unknown>;
    try {
      info = await ask(`${POLY_API}/info/${id}`);
      files = await ask(`${POLY_API}/files/${id}`);
    } catch (error) {
      if (error instanceof AssetError && /HTTP 40[04]/.test(error.message)) {
        throw unknownAsset(asset);
      }
      throw error;
    }
    // A texture's glTF brings its maps and the material that joins them.
    const hdri = POLY_KINDS[Number(info['type'])] === 'hdri';
    const sizes = record(files[hdri ? 'hdri' : 'gltf']);
    const size = record(sizes[resolution]);
    const main = record(size[hdri ? 'hdr' : 'gltf']);
    if (text(main['url']) === '') {
      throw noResolution(asset, resolution, Object.keys(sizes));
    }
    return {
      name: text(info['name']),
      source: 'Poly Haven',
      page: `https://polyhaven.com/a/${id}`,
      files: [
        polyRemote(main),
        ...Object.entries(record(main['include'])).map(([path, entry]) => polyRemote(entry, path)),
      ],
    };
  },
};

const AMBIENT_API = 'https://ambientcg.com/api/v3/assets';
const AMBIENT_TYPES: Readonly<Record<AssetKind, string>> = {
  texture: 'material',
  hdri: 'hdri',
  model: '3d-model',
};

async function ambientAssets(query: Readonly<Record<string, string>>): Promise<Record<string, unknown>[]> {
  const answer = await ask(`${AMBIENT_API}?${new URLSearchParams(query).toString()}`);
  return Array.isArray(answer['assets']) ? answer['assets'].map(record) : [];
}

const ambientCg: Source = {
  id: 'ambientcg',
  title: 'ambientCG',
  async search(words, kind, most) {
    const assets = await ambientAssets({
      q: words.join(' '),
      type: kind === undefined ? Object.values(AMBIENT_TYPES).join(',') : AMBIENT_TYPES[kind],
      limit: String(most),
      include: 'title,type',
    });
    return assets.map((value) => ({
      asset: `ambientcg/${text(value['id'])}`,
      name: text(value['title']),
      kind: ASSET_KINDS.find((one) => AMBIENT_TYPES[one] === value['type']) ?? 'texture',
      page: `https://ambientcg.com/a/${text(value['id'])}`,
    }));
  },
  async locate(id, resolution) {
    const asset = `ambientcg/${id}`;
    const [found] = await ambientAssets({ id, include: 'title,downloads' });
    if (found === undefined) {
      throw unknownAsset(asset);
    }
    const downloads = (Array.isArray(found['downloads']) ? found['downloads'] : []).map(record);
    const wanted = resolution.toUpperCase();
    const sized = downloads.filter((one) => text(one['attributes']).split('-')[0] === wanted);
    const chosen = sized.find((one) => text(one['attributes']).endsWith('-JPG')) ?? sized[0];
    if (chosen === undefined) {
      const offered = downloads.map((one) => (text(one['attributes']).split('-')[0] ?? '').toLowerCase());
      throw noResolution(asset, resolution, [...new Set(offered)]);
    }
    return {
      name: text(found['title']),
      source: 'ambientCG',
      page: `https://ambientcg.com/a/${id}`,
      files: [
        {
          url: text(chosen['url']),
          path: `${id}_${text(chosen['attributes'])}.${text(chosen['extension'])}`,
        },
      ],
    };
  },
};

export const SOURCES: readonly Source[] = [polyHaven, ambientCg];
