import {
  closeSync,
  existsSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  readSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { basename, isAbsolute, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { cachedEntries } from './class-cache.js';
import { errorMessage } from './errors.js';
import { sortedByFileName } from './file-order.js';
import { walkProject } from './project-walk.js';
import { isRecord } from './records.js';

export type UidEntry = readonly [id: bigint, path: string];

interface UidMend {
  readonly moved: readonly (readonly [id: bigint, from: string, to: string])[];
  readonly dropped: readonly UidEntry[];
  readonly added: readonly UidEntry[];
}

const CACHE = join('.godot', 'uid_cache.bin');
const RES = 'res://';
const UID = 'uid://';
const NOTHING: UidMend = { moved: [], dropped: [], added: [] };
const CLASS_LIST = join('.godot', 'global_script_class_cache.cfg');

export function uidCacheEntries(data: Buffer): UidEntry[] | null {
  if (data.length < 4) {
    return null;
  }
  const count = data.readUInt32LE(0);
  const paths = new Map<bigint, string>();
  let at = 4;
  for (let entry = 0; entry < count; entry++) {
    if (at + 12 > data.length) {
      return null;
    }
    const id = data.readBigUInt64LE(at);
    const length = data.readUInt32LE(at + 8);
    at += 12;
    if (at + length > data.length) {
      return null;
    }
    paths.set(id, data.toString('utf8', at, at + length));
    at += length;
  }
  return [...paths];
}

export function encodedUidCache(entries: readonly UidEntry[]): Buffer {
  const parts = [Buffer.alloc(4)];
  parts[0]?.writeUInt32LE(entries.length, 0);
  for (const [id, path] of entries) {
    const named = Buffer.from(path, 'utf8');
    const head = Buffer.alloc(12);
    head.writeBigUInt64LE(id, 0);
    head.writeUInt32LE(named.length, 8);
    parts.push(head, named);
  }
  return Buffer.concat(parts);
}

function uidOfText(text: string): bigint | null {
  if (!text.startsWith(UID) || text.length === UID.length) {
    return null;
  }
  let id = 0n;
  for (const character of text.slice(UID.length)) {
    const code = character.charCodeAt(0);
    let digit: number;
    if (code >= 0x61 && code <= 0x7a) {
      digit = code - 0x61;
    } else if (code >= 0x30 && code <= 0x39) {
      digit = code - 0x30 + 25;
    } else {
      return null;
    }
    id = id * 34n + BigInt(digit);
  }
  return id & 0x7fff_ffff_ffff_ffffn;
}

function presenceIn(projectPath: string): (path: string) => boolean {
  const listed = new Map<string, ReadonlySet<string>>();
  return (path) => {
    const inside = path.slice(RES.length);
    const slash = inside.lastIndexOf('/');
    const folder = slash < 0 ? '' : inside.slice(0, slash);
    let names = listed.get(folder);
    if (names === undefined) {
      try {
        names = new Set(readdirSync(join(projectPath, folder)));
      } catch {
        names = new Set();
      }
      listed.set(folder, names);
    }
    return names.has(inside.slice(slash + 1));
  };
}

const HEAD_BYTES = 4096;
const IMPORT_UID = /^uid="(uid:\/\/[^"]*)"/m;
const HEADER_UID = /^\[gd_(?:scene|resource)\b[^\]\n]*\buid="(uid:\/\/[^"]*)"/;

interface ReadUid {
  readonly size: number;
  readonly mtimeMs: number;
  readonly ctimeMs: number;
  readonly text: string | undefined;
}

const SETTLED_MS = 2000;

// Keyed by the file's full path in memory, and by its path inside the project in the kept file.
const uidsRead = new Map<string, ReadUid>();

const UIDS_FILE = join('.godot', 'gdharness', 'uids-read.json');

interface Reading {
  readonly used: Set<string>;
  fresh: boolean;
}

function loadUids(projectPath: string): void {
  try {
    const parsed: unknown = JSON.parse(readFileSync(join(projectPath, UIDS_FILE), 'utf8'));
    for (const [name, entry] of Object.entries(isRecord(parsed) ? parsed : {})) {
      const path = join(projectPath, name);
      if (!Array.isArray(entry) || uidsRead.has(path)) {
        continue;
      }
      const [size, mtimeMs, ctimeMs, text] = entry as unknown[];
      if (
        typeof size === 'number' &&
        typeof mtimeMs === 'number' &&
        typeof ctimeMs === 'number' &&
        (typeof text === 'string' || text === null)
      ) {
        uidsRead.set(path, { size, mtimeMs, ctimeMs, text: text ?? undefined });
      }
    }
  } catch {
    // Costs only reading the files again.
  }
}

function saveUids(projectPath: string, used: ReadonlySet<string>): void {
  const kept: Record<string, [number, number, number, string | null]> = {};
  for (const path of used) {
    const known = uidsRead.get(path);
    if (known !== undefined) {
      const name = relative(projectPath, path).replaceAll('\\', '/');
      kept[name] = [known.size, known.mtimeMs, known.ctimeMs, known.text ?? null];
    }
  }
  try {
    mkdirSync(join(projectPath, '.godot', 'gdharness'), { recursive: true });
    writeFileSync(join(projectPath, UIDS_FILE), JSON.stringify(kept));
  } catch {
    // Keeps no uids.
  }
}

export function forgetUidsRead(): void {
  uidsRead.clear();
}

function uidIn(path: string, pattern: RegExp | null, reading: Reading): string | undefined {
  try {
    const stat = statSync(path);
    const known = uidsRead.get(path);
    if (
      known !== undefined &&
      known.size === stat.size &&
      known.mtimeMs === stat.mtimeMs &&
      known.ctimeMs === stat.ctimeMs
    ) {
      reading.used.add(path);
      return known.text;
    }
    const head = headOf(path);
    const text = pattern === null ? head.trim() : head.match(pattern)?.[1];
    // A file written twice within a clock tick keeps its stamp, so one changed this recently is read again next time.
    if (Math.max(stat.mtimeMs, stat.ctimeMs) < Date.now() - SETTLED_MS) {
      uidsRead.set(path, { size: stat.size, mtimeMs: stat.mtimeMs, ctimeMs: stat.ctimeMs, text });
      reading.used.add(path);
      reading.fresh = true;
    }
    return text;
  } catch {
    return undefined;
  }
}

function headOf(path: string): string {
  const file = openSync(path, 'r');
  try {
    const head = Buffer.alloc(HEAD_BYTES);
    return head.toString('utf8', 0, readSync(file, head, 0, HEAD_BYTES, 0));
  } finally {
    closeSync(file);
  }
}

function declared(
  path: string,
  name: string,
  beside: ReadonlySet<string>,
  reading: Reading,
): readonly [text: string, owner: string] | null {
  // A sidecar whose file is gone declares nothing: the editor leaves it behind when a file is
  // deleted outside it, and the cache must not be pointed at a path with nothing there.
  const ownerPresent = (sidecar: string): boolean =>
    beside.has(basename(name).slice(0, -sidecar.length)) || existsSync(path.slice(0, -sidecar.length));
  if (name.endsWith('.uid')) {
    const text = ownerPresent('.uid') ? uidIn(path, null, reading) : undefined;
    return text === undefined ? null : [text, name.slice(0, -'.uid'.length)];
  }
  const pattern = name.endsWith('.import')
    ? IMPORT_UID
    : name.endsWith('.tscn') || name.endsWith('.tres')
      ? HEADER_UID
      : null;
  const text =
    pattern === null || (name.endsWith('.import') && !ownerPresent('.import'))
      ? undefined
      : uidIn(path, pattern, reading);
  if (text === undefined) {
    return null;
  }
  return [text, name.endsWith('.import') ? name.slice(0, -'.import'.length) : name];
}

// The engine's scan skips dot-named folders and files and folders holding a `.gdignore` or a
// `project.godot`, and the later of two files declaring one id wins, so the walk goes in reverse.
function declaringFiles(
  projectPath: string,
  wanted: ReadonlySet<bigint> | null,
  reading: Reading = { used: new Set(), fresh: false },
): Map<bigint, string> {
  const found = new Map<bigint, string>();
  for (const folder of walkProject(projectPath, { withOurs: true, reversed: true }).folders) {
    const prefix = folder.folder === '' ? '' : `${folder.folder}/`;
    const beside = new Set(folder.files.map((file) => file.name));
    const files = sortedByFileName(folder.files.toReversed(), (file) => declaredFor(file.name)).toReversed();
    for (const file of files) {
      if (wanted !== null && found.size === wanted.size) {
        return found;
      }
      const declaration = declared(join(folder.path, file.name), `${prefix}${file.name}`, beside, reading);
      recordDeclaration(declaration, wanted, found);
    }
  }
  return found;
}

function declaredFor(name: string): string {
  for (const sidecar of ['.uid', '.import']) {
    if (name.endsWith(sidecar)) {
      return name.slice(0, -sidecar.length);
    }
  }
  return name;
}

function recordDeclaration(
  declaration: readonly [text: string, owner: string] | null,
  wanted: ReadonlySet<bigint> | null,
  found: Map<bigint, string>,
): void {
  const id = declaration === null ? null : uidOfText(declaration[0]);
  if (declaration !== null && id !== null && (wanted === null || wanted.has(id)) && !found.has(id)) {
    found.set(id, `${RES}${declaration[1]}`);
  }
}

export function uidTargets(projectPath: string, texts: readonly string[]): Map<string, string> {
  const ids = new Map<bigint, string[]>();
  for (const text of texts) {
    const id = uidOfText(text);
    if (id !== null) {
      ids.set(id, [...(ids.get(id) ?? []), text]);
    }
  }
  const targets = new Map<string, string>();
  if (ids.size === 0) {
    return targets;
  }
  for (const [id, path] of declaringFiles(projectPath, new Set(ids.keys()))) {
    for (const text of ids.get(id) ?? []) {
      targets.set(text, path);
    }
  }
  return targets;
}

export function mendUidCache(projectPath: string): UidMend {
  const cache = join(projectPath, CACHE);
  let data: Buffer;
  try {
    data = readFileSync(cache);
  } catch {
    return NOTHING;
  }
  const entries = uidCacheEntries(data);
  if (entries === null) {
    return NOTHING;
  }
  const present = presenceIn(projectPath);
  const gone = entries.filter(([, path]) => path.startsWith(RES) && !present(path));
  loadUids(projectPath);
  const reading: Reading = { used: new Set(), fresh: false };
  const now = declaringFiles(projectPath, null, reading);
  if (reading.fresh) {
    saveUids(projectPath, reading.used);
  }
  const known = new Set(entries.map(([id]) => id));
  const added: UidEntry[] = [...now]
    .filter(([id]) => !known.has(id))
    .toSorted(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  if (gone.length === 0 && added.length === 0) {
    return NOTHING;
  }
  const goneIds = new Set(gone.map(([id]) => id));
  const moved: [bigint, string, string][] = [];
  const dropped: UidEntry[] = [];
  for (const [id, path] of gone) {
    const to = now.get(id);
    if (to === undefined) {
      dropped.push([id, path]);
    } else {
      moved.push([id, path, to]);
    }
  }
  const written = `${cache}.${String(process.pid)}.mending`;
  const kept = entries.flatMap(([id, path]): UidEntry[] => {
    if (!goneIds.has(id)) {
      return [[id, path]];
    }
    const to = now.get(id);
    return to === undefined ? [] : [[id, to]];
  });
  writeFileSync(written, encodedUidCache([...kept, ...added]));
  try {
    renameSync(written, cache);
  } catch (error) {
    rmSync(written, { force: true });
    throw error;
  }
  return { moved, dropped, added };
}

type GoneClass = readonly [name: string, path: string];

export function mendClassList(projectPath: string): readonly GoneClass[] {
  const file = join(projectPath, CLASS_LIST);
  const entries = cachedEntries(projectPath);
  if (entries === null) {
    return [];
  }
  const present = presenceIn(projectPath);
  const gone: GoneClass[] = [];
  const kept: string[] = [];
  for (const [name, entry] of entries) {
    const path = /"path":\s*"([^"]*)"/.exec(entry)?.[1];
    if (path?.startsWith(RES) === true && !present(path)) {
      gone.push([name, path]);
    } else {
      kept.push(entry);
    }
  }
  if (gone.length === 0) {
    return [];
  }
  if (readFileSync(file, 'utf8') !== `list=[${[...entries.values()].join(', ')}]\n`) {
    throw new Error('it is not in the form Godot writes, so it is left as it is');
  }
  const written = `${file}.${String(process.pid)}.mending`;
  writeFileSync(written, `list=[${kept.join(', ')}]\n`);
  try {
    renameSync(written, file);
  } catch (error) {
    rmSync(written, { force: true });
    throw error;
  }
  return gone;
}

export function programArgumentsOf(command: string, args: readonly string[]): readonly string[] {
  const name = basename(command);
  const inner = args[2];
  if (name === 'taskset' && args[0] === '-c' && inner !== undefined) {
    return programArgumentsOf(inner, args.slice(3));
  }
  const end = args.indexOf('--');
  const wrapped = args[end + 1];
  if (name === 'setpriv' && end >= 0 && wrapped !== undefined) {
    return programArgumentsOf(wrapped, args.slice(end + 2));
  }
  return args;
}

function projectStarted(args: readonly string[], cwd: string | URL | undefined): string | null {
  const at = args.indexOf('--path');
  const named = at < 0 ? undefined : args[at + 1];
  if (named === undefined) {
    return null;
  }
  const from = cwd === undefined ? process.cwd() : cwd instanceof URL ? fileURLToPath(cwd) : cwd;
  const project = isAbsolute(named) ? named : resolve(from, named);
  return existsSync(join(project, 'project.godot')) ? project : null;
}

const sharedMends = new Map<string, { current: boolean }>();

export function shareMends(projectPath: string): () => void {
  const project = resolve(projectPath);
  sharedMends.set(project, { current: false });
  return () => {
    sharedMends.delete(project);
  };
}

export function mendAgainNextStart(projectPath: string): void {
  const shared = sharedMends.get(resolve(projectPath));
  if (shared !== undefined) {
    shared.current = false;
  }
}

export function mendBeforeStart(args: readonly string[], cwd: string | URL | undefined): void {
  const project = projectStarted(args, cwd);
  if (project === null) {
    return;
  }
  const shared = sharedMends.get(resolve(project));
  if (shared?.current === true) {
    return;
  }
  mendNow(project);
  if (shared !== undefined) {
    shared.current = true;
  }
}

let ownFile: ((path: string) => boolean) | undefined;

export function countGoneFilesOf(isOwn: (path: string) => boolean): () => void {
  ownFile = isOwn;
  return () => {
    ownFile = undefined;
  };
}

function goneNames(gone: readonly (readonly [named: string, path: string])[]): string {
  const named = gone.filter(([, path]) => ownFile?.(path) !== true).map(([name]) => name);
  const own = gone.length - named.length;
  return [...named, ...(own === 0 ? [] : [`${String(own)} of gdharness's own scripts`])].join(', ');
}

function mendNow(project: string): void {
  const where = join(project, CACHE);
  try {
    const { moved, dropped, added } = mendUidCache(project);
    if (added.length > 0) {
      const named = added.map(([, path]) => path).join(', ');
      process.stderr.write(`uid cache: added what files declare and it lacked in ${where}: ${named}\n`);
    }
    if (moved.length > 0) {
      const named = moved.map(([, from, to]) => `${from} to ${to}`).join(', ');
      process.stderr.write(`uid cache: moved what names a file gone in ${where}: ${named}\n`);
    }
    if (dropped.length > 0) {
      const named = goneNames(dropped.map(([, path]) => [path, path]));
      process.stderr.write(`uid cache: dropped what names a file gone from ${where}: ${named}\n`);
    }
  } catch (error) {
    const said = errorMessage(error);
    process.stderr.write(`uid cache: could not rewrite ${where}, which names files gone: ${said}\n`);
  }
  mendClassListBeforeStart(project);
}

function mendClassListBeforeStart(project: string): void {
  const where = join(project, CLASS_LIST);
  try {
    const dropped = mendClassList(project);
    if (dropped.length > 0) {
      const named = goneNames(dropped.map(([name, path]) => [`${name} at ${path}`, path]));
      process.stderr.write(`class list: dropped what names a file gone from ${where}: ${named}\n`);
    }
  } catch (error) {
    const said = errorMessage(error);
    process.stderr.write(`class list: could not rewrite ${where}, which names files gone: ${said}\n`);
  }
}
