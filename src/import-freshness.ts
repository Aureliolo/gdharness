/**
 * Whether a project's imports are behind its files, read off the files with no engine, so a run can bring them up to date
 * before it starts. An editor an agent drives never takes in a changed file (it needs window focus), so a game would read the old import.
 */

import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { walkProject } from './project-walk.js';
import { isRecord } from './records.js';
import { importRecord } from './reimport.js';

interface StaleImport {
  readonly path: string;
  readonly reason: string;
}

/** The extensions the engine imports without a plugin, equal to `IMPORTABLE_EXTENSIONS` in `import_pipeline.gd`. */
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

/**
 * Hashes kept by the size and modification time they were taken at, so a later run hashes only what changed. The judgement
 * stays the content's: a file rewritten byte for byte is current, as the editor takes it.
 */
const hashes = new Map<string, { size: number; mtimeMs: number; ctimeMs: number; md5: string }>();

/** Files [method staleImports] hashed or matched on this walk, and whether any needed a fresh hash. */
let walked: { used: Set<string>; fresh: boolean } | null = null;

const HASH_FILE = join('.godot', 'gdharness', 'source-md5.json');

/** Reads the hashes an earlier process kept, so a new process hashes only what changed since. */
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
    // No file, or one half written: every hash is taken again, which is only slower.
  }
}

/** Drops the hashes held in this process, as a new process starts without them. */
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
    // A project that cannot be written to keeps no hashes.
  }
}

function md5Of(file: string): string | null {
  let stats: ReturnType<typeof statSync>;
  try {
    stats = statSync(file);
  } catch {
    return null;
  }
  const known = hashes.get(file);
  // The change time too, which a program setting the modification time back does not move, so a same-size rewrite is read again.
  if (
    known !== undefined &&
    known.size === stats.size &&
    known.mtimeMs === stats.mtimeMs &&
    known.ctimeMs === stats.ctimeMs
  ) {
    walked?.used.add(file);
    return known.md5;
  }
  let md5: string;
  try {
    md5 = createHash('md5').update(readFileSync(file)).digest('hex');
  } catch {
    return null;
  }
  hashes.set(file, { size: stats.size, mtimeMs: stats.mtimeMs, ctimeMs: stats.ctimeMs, md5 });
  if (walked !== null) {
    walked.used.add(file);
    walked.fresh = true;
  }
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

/**
 * What the import of each of [param resPaths] wrote into the project itself rather than under `.godot`, by source. A CSV's
 * import writes one `.translation` per language beside it, which internationalization/locale/translations has to name.
 */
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

/**
 * The md5 of each sidecar as the editor last imported it, from the newest filesystem cache under `.godot/editor`, read as
 * `import_pipeline.gd` reads it, or empty without one.
 */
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

/**
 * Why the import of [param resPath] is behind it, or null. The checks are `project_import status`'s that need no importer,
 * in its order and words. A failed import records its source's hash and writes no output, so it is behind only once its source changes.
 */
function behind(
  projectPath: string,
  resPath: string,
  sidecarFile: string,
  sidecar: string,
  importedFrom: ReadonlyMap<string, string>,
): string | null {
  const imported = importedFrom.get(resPath);
  if (imported !== undefined && md5Of(sidecarFile) !== imported) {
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
  if (outputs.some((output) => !existsSync(onDisk(projectPath, output)))) {
    return 'its imported output is not on disk';
  }
  const source = unquoted(deps.get('source_file'));
  if (source !== '' && source !== resPath) {
    return `its import file was written for ${source}`;
  }
  const recorded = recordedSourceMd5(projectPath, resPath);
  if (recorded === '') {
    return 'its import recorded no hash of its source';
  }
  const current = md5Of(onDisk(projectPath, resPath));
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

function recordedSourceMd5(projectPath: string, resPath: string): string {
  try {
    return (
      /^source_md5="([0-9a-f]*)"/m.exec(readFileSync(importRecord(projectPath, resPath), 'utf8'))?.[1] ?? ''
    );
  } catch {
    return '';
  }
}

/**
 * Every file whose import is behind it, walked as the engine's scan walks, less the installed addons, as `project_import status`
 * does. A file with an importable extension and no import file is not imported. A sidecar whose source has gone is left to status.
 */
export function staleImports(projectPath: string): StaleImport[] {
  const stale: StaleImport[] = [];
  const importedFrom = importedSidecarMd5s(projectPath);
  loadHashes(projectPath);
  const own = { used: new Set<string>(), fresh: false };
  walked = own;
  try {
    collectStale(projectPath, importedFrom, stale);
  } finally {
    walked = null;
  }
  if (own.fresh && existsSync(join(projectPath, '.godot'))) {
    saveHashes(projectPath, own.used);
  }
  return stale.toSorted((one, other) => one.path.localeCompare(other.path));
}

function collectStale(
  projectPath: string,
  importedFrom: ReadonlyMap<string, string>,
  stale: StaleImport[],
): void {
  for (const folder of walkProject(projectPath).folders) {
    const resDirectory = folder.folder === '' ? 'res://' : `res://${folder.folder}/`;
    for (const file of folder.files) {
      if (file.twin || file.name.endsWith('.import')) {
        continue;
      }
      const resPath = `${resDirectory}${file.name}`;
      const reason = staleReasonOfFile(projectPath, folder.path, file.name, resPath, importedFrom);
      if (reason !== null) {
        stale.push({ path: resPath, reason });
      }
    }
  }
}

function staleReasonOfFile(
  projectPath: string,
  directory: string,
  name: string,
  resPath: string,
  importedFrom: ReadonlyMap<string, string>,
): string | null {
  // The sidecar is asked of the file system, which spells names as it opens them: Windows and macOS open `Hero.png.import`
  // and `hero.png.import` as one file.
  const sidecarFile = join(directory, `${name}.import`);
  if (existsSync(sidecarFile)) {
    let sidecar: string;
    try {
      sidecar = readFileSync(sidecarFile, 'utf8');
    } catch {
      return null;
    }
    return behind(projectPath, resPath, sidecarFile, sidecar, importedFrom);
  }
  const extension = name.slice(name.lastIndexOf('.') + 1).toLowerCase();
  return IMPORTABLE.has(extension) ? 'it has not been imported' : null;
}
