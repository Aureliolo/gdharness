import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readdirSync, readFileSync, type Stats, writeFileSync } from 'node:fs';
import { readFile, stat } from 'node:fs/promises';
import { join } from 'node:path';
import { errorCode } from './errors.js';
import { walkProject } from './project-walk.js';
import { isRecord } from './records.js';
import { importRecord } from './reimport.js';

interface StaleImport {
  readonly path: string;
  readonly reason: string;
}

export const IMPORTABLE_EXTENSIONS: readonly string[] = [
  'png',
  'jpg',
  'jpeg',
  'webp',
  'svg',
  'bmp',
  'tga',
  'exr',
  'hdr',
  'dds',
  'ktx',
  'wav',
  'mp3',
  'ogg',
  'ttf',
  'otf',
  'ttc',
  'otc',
  'woff',
  'woff2',
  'pfb',
  'pfm',
  'fnt',
  'font',
  'glb',
  'gltf',
  'fbx',
  'obj',
  'dae',
  'csv',
  'glsl',
];

const IMPORTABLE = new Set(IMPORTABLE_EXTENSIONS);

const hashes = new Map<string, { size: number; mtimeMs: number; ctimeMs: number; md5: string }>();

interface Walked {
  readonly used: Set<string>;
  fresh: boolean;
}

export interface ImportReads {
  readonly stat: (file: string) => Promise<Stats>;
  readonly read: (file: string) => Promise<Buffer>;
}

const DISK: ImportReads = { stat: (file) => stat(file), read: (file) => readFile(file) };

// A mac allows a process 256 open files, so fewer assets than that are read at once.
const ASSETS_AT_ONCE = 64;

interface Check {
  readonly projectPath: string;
  readonly importedFrom: ReadonlyMap<string, string>;
  readonly walked: Walked;
  readonly reads: ImportReads;
}

interface Asset {
  readonly directory: string;
  readonly name: string;
  readonly resPath: string;
}

const HASH_FILE = join('.godot', 'gdharness', 'source-md5.json');

function loadHashes(projectPath: string): void {
  try {
    const parsed: unknown = JSON.parse(readFileSync(join(projectPath, HASH_FILE), 'utf8'));
    for (const [file, entry] of Object.entries(isRecord(parsed) ? parsed : {})) {
      if (!Array.isArray(entry) || hashes.has(file)) {
        continue;
      }
      const [size, mtimeMs, ctimeMs, md5] = entry as unknown[];
      if (
        typeof size === 'number' &&
        typeof mtimeMs === 'number' &&
        typeof ctimeMs === 'number' &&
        typeof md5 === 'string'
      ) {
        hashes.set(file, { size, mtimeMs, ctimeMs, md5 });
      }
    }
  } catch {
    // Costs only a rehash.
  }
}

export function forgetHashes(): void {
  hashes.clear();
}

function saveHashes(projectPath: string, used: ReadonlySet<string>): void {
  const kept: Record<string, [number, number, number, string]> = {};
  for (const file of used) {
    const known = hashes.get(file);
    if (known !== undefined) {
      kept[file] = [known.size, known.mtimeMs, known.ctimeMs, known.md5];
    }
  }
  try {
    mkdirSync(join(projectPath, '.godot', 'gdharness'), { recursive: true });
    writeFileSync(join(projectPath, HASH_FILE), JSON.stringify(kept));
  } catch {
    // Keeps no hashes.
  }
}

async function md5Of(check: Check, file: string): Promise<string | null> {
  let stats: Stats;
  try {
    stats = await check.reads.stat(file);
  } catch {
    return null;
  }
  const known = hashes.get(file);
  if (
    known !== undefined &&
    known.size === stats.size &&
    known.mtimeMs === stats.mtimeMs &&
    known.ctimeMs === stats.ctimeMs
  ) {
    check.walked.used.add(file);
    return known.md5;
  }
  let md5: string;
  try {
    md5 = createHash('md5')
      .update(await check.reads.read(file))
      .digest('hex');
  } catch {
    return null;
  }
  hashes.set(file, { size: stats.size, mtimeMs: stats.mtimeMs, ctimeMs: stats.ctimeMs, md5 });
  check.walked.used.add(file);
  check.walked.fresh = true;
  return md5;
}

function sectionOf(text: string, section: string): Map<string, string> {
  const keys = new Map<string, string>();
  let inside = false;
  for (const line of text.split(/\r?\n/)) {
    const header = /^\[([^\]]+)\]\s*$/.exec(line);
    if (header !== null) {
      inside = header[1] === section;
      continue;
    }
    const pair = inside ? /^([A-Za-z0-9_./]+)=(.*)$/.exec(line) : null;
    if (pair?.[1] !== undefined && pair[2] !== undefined) {
      keys.set(pair[1], pair[2]);
    }
  }
  return keys;
}

function unquoted(value: string | undefined): string {
  return value === undefined ? '' : value.replace(/^"(.*)"$/, '$1');
}

function listed(value: string | undefined): string[] {
  return [...(value ?? '').matchAll(/"((?:[^"\\]|\\.)*)"/g)].map((match) => match[1] ?? '');
}

export function importedIntoTheProject(
  projectPath: string,
  resPaths: readonly string[],
): Record<string, string[]> {
  const wrote: Record<string, string[]> = {};
  for (const resPath of resPaths) {
    let sidecar: string;
    try {
      sidecar = readFileSync(`${onDisk(projectPath, resPath)}.import`, 'utf8');
    } catch {
      continue;
    }
    const outputs = listed(sectionOf(sidecar, 'deps').get('dest_files')).filter(
      (output) => output.startsWith('res://') && !output.startsWith('res://.godot/'),
    );
    if (outputs.length > 0) {
      wrote[resPath] = outputs;
    }
  }
  return wrote;
}

function onDisk(projectPath: string, resPath: string): string {
  return join(projectPath, resPath.slice('res://'.length));
}

function importedSidecarMd5s(projectPath: string): Map<string, string> {
  const editor = join(projectPath, '.godot', 'editor');
  const newest = newestFilesystemCache(editor);
  if (newest < 0) {
    return new Map<string, string>();
  }
  let text: string;
  try {
    text = readFileSync(join(editor, `filesystem_cache${newest}`), 'utf8');
  } catch {
    return new Map<string, string>();
  }
  return sidecarMd5sIn(text);
}

function newestFilesystemCache(editor: string): number {
  let newest = -1;
  try {
    for (const name of readdirSync(editor)) {
      const version = /^filesystem_cache(\d+)$/.exec(name)?.[1];
      if (version !== undefined) {
        newest = Math.max(newest, Number(version));
      }
    }
  } catch {
    return -1;
  }
  return newest;
}

function sidecarMd5sIn(text: string): Map<string, string> {
  const found = new Map<string, string>();
  // The first line is the import settings version. A "::<dir>::<time>" line opens each directory, and a file line has nine
  // "::" fields, the eighth "<>"-separated with the sidecar's md5 sixth.
  let directory = 'res://';
  for (const line of text
    .split(/\r?\n/)
    .slice(1)
    .map((one) => one.trim())) {
    if (line === '') {
      continue;
    }
    const fields = line.split('::');
    if (line.startsWith('::')) {
      if (fields.length === 3) {
        directory = fields[1] ?? directory;
      }
      continue;
    }
    const md5 = sidecarMd5Of(fields);
    if (md5 !== undefined) {
      found.set(`${directory}${directory.endsWith('/') ? '' : '/'}${fields[0]}`, md5);
    }
  }
  return found;
}

function sidecarMd5Of(fields: readonly string[]): string | undefined {
  const slices = fields.length < 9 ? [] : (fields[7] ?? '').split('<>');
  const md5 = slices[5];
  return slices.length >= 7 && md5 !== undefined && md5 !== '' ? md5 : undefined;
}

async function behind(
  check: Check,
  resPath: string,
  sidecarFile: string,
  sidecar: string,
): Promise<string | null> {
  const { projectPath, reads } = check;
  const imported = check.importedFrom.get(resPath);
  if (imported !== undefined && (await md5Of(check, sidecarFile)) !== imported) {
    return 'its import file changed after it was imported, as setting an option does';
  }
  const remap = sectionOf(sidecar, 'remap');
  const importer = unquoted(remap.get('importer'));
  if (importer === 'keep' || importer === 'skip') {
    return null;
  }
  const deps = sectionOf(sidecar, 'deps');
  const outputs = listed(deps.get('dest_files'));
  const incomplete = incompleteSidecar(remap, outputs);
  if (incomplete !== null) {
    return incomplete;
  }
  const written = await Promise.all(
    outputs.map((output) =>
      reads.stat(onDisk(projectPath, output)).then(
        () => true,
        () => false,
      ),
    ),
  );
  if (written.includes(false)) {
    return 'its imported output is not on disk';
  }
  const source = unquoted(deps.get('source_file'));
  if (source !== '' && source !== resPath) {
    return `its import file was written for ${source}`;
  }
  const recorded = await recordedSourceMd5(check, resPath);
  if (recorded === '') {
    return 'its import recorded no hash of its source';
  }
  const current = await md5Of(check, onDisk(projectPath, resPath));
  return current === null || current === recorded ? null : 'the source changed after it was imported';
}

function incompleteSidecar(remap: ReadonlyMap<string, string>, outputs: readonly string[]): string | null {
  if (remap.get('valid') === 'false') {
    return null;
  }
  if (!remap.has('uid')) {
    return 'its import file has no uid, which the import writes';
  }
  if (outputs.length === 0 && ![...remap.keys()].some((key) => key.startsWith('path'))) {
    return 'its import file names no imported output, as one written before the engine imports from it does';
  }
  return null;
}

async function recordedSourceMd5(check: Check, resPath: string): Promise<string> {
  try {
    const record = await check.reads.read(importRecord(check.projectPath, resPath));
    return /^source_md5="([0-9a-f]*)"/m.exec(record.toString('utf8'))?.[1] ?? '';
  } catch {
    return '';
  }
}

export async function staleImports(projectPath: string, reads: ImportReads = DISK): Promise<StaleImport[]> {
  const stale: StaleImport[] = [];
  const check: Check = {
    projectPath,
    importedFrom: importedSidecarMd5s(projectPath),
    walked: { used: new Set<string>(), fresh: false },
    reads,
  };
  loadHashes(projectPath);
  const assets = collectAssets(projectPath, stale);
  let next = 0;
  const work = async (): Promise<void> => {
    for (let asset = assets[next++]; asset !== undefined; asset = assets[next++]) {
      const reason = await staleReasonOfFile(check, asset);
      if (reason !== null) {
        stale.push({ path: asset.resPath, reason });
      }
    }
  };
  await Promise.all(Array.from({ length: Math.min(ASSETS_AT_ONCE, assets.length) }, work));
  if (check.walked.fresh && existsSync(join(projectPath, '.godot'))) {
    saveHashes(projectPath, check.walked.used);
  }
  return stale.toSorted((one, other) => one.path.localeCompare(other.path));
}

function collectAssets(projectPath: string, stale: StaleImport[]): Asset[] {
  const assets: Asset[] = [];
  for (const folder of walkProject(projectPath).folders) {
    const resDirectory = folder.folder === '' ? 'res://' : `res://${folder.folder}/`;
    const listing = new Set(folder.files.map((file) => file.name.toLowerCase()));
    for (const file of folder.files) {
      if (file.twin || file.name.endsWith('.import')) {
        continue;
      }
      const resPath = `${resDirectory}${file.name}`;
      if (mayHaveSidecar(file.name, listing)) {
        assets.push({ directory: folder.path, name: file.name, resPath });
        continue;
      }
      const reason = withoutSidecar(file.name);
      if (reason !== null) {
        stale.push({ path: resPath, reason });
      }
    }
  }
  return assets;
}

async function staleReasonOfFile(check: Check, { directory, name, resPath }: Asset): Promise<string | null> {
  // The sidecar is asked of the file system, which spells names as it opens them: Windows and macOS open `Hero.png.import`
  // and `hero.png.import` as one file.
  const sidecarFile = join(directory, `${name}.import`);
  let sidecar: string;
  try {
    sidecar = (await check.reads.read(sidecarFile)).toString('utf8');
  } catch (error) {
    return errorCode(error) === 'ENOENT' ? withoutSidecar(name) : null;
  }
  return await behind(check, resPath, sidecarFile, sidecar);
}

const PLAIN_NAME = /^[ -~]*$/;

function mayHaveSidecar(name: string, listing: ReadonlySet<string>): boolean {
  return !PLAIN_NAME.test(name) || listing.has(`${name}.import`.toLowerCase());
}

function withoutSidecar(name: string): string | null {
  const extension = name.slice(name.lastIndexOf('.') + 1).toLowerCase();
  return IMPORTABLE.has(extension) ? 'it has not been imported' : null;
}
