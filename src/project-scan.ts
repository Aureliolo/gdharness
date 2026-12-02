/** What a project directory shows with no engine: its kinds of file and where text occurs. */

import { existsSync, readFileSync, statSync } from 'node:fs';
import { basename, dirname, extname, join, relative, resolve, sep } from 'node:path';
import { errorMessage } from './errors.js';
import { bytesOf, statOf } from './listed-reads.js';
import { realAsFarAsItExists, relativeWithin, sameEntry } from './paths.js';
import { type LeftOut, leftOutAt, leftOutsOnPath, VERSION_MARKER, walkProject } from './project-walk.js';
import { uidCacheEntries } from './uid-cache.js';

export { VERSION_MARKER };

function extensionOf(name: string): string {
  return extname(name).slice(1).toLowerCase();
}

/**
 * gdharness marks the addon it installs with its version. The engine loads it, but the next
 * upgrade replaces it.
 */
export function installedByUs(directory: string): boolean {
  return existsSync(join(directory, VERSION_MARKER));
}

interface ProjectStructure {
  scenes: number;
  scripts: number;
  assets: number;
  other: number;
}

const SCENE_EXTENSIONS = new Set(['tscn', 'scn']);

/** What the engine writes beside a file it imports or gives a uid, which is no file of the project's own. */
const SIDECAR_EXTENSIONS = new Set(['import', 'uid']);

const ASSET_EXTENSIONS = new Set([
  'png',
  'jpg',
  'jpeg',
  'webp',
  'svg',
  'bmp',
  'tga',
  'exr',
  'hdr',
  'ktx',
  'dds',
  'ttf',
  'otf',
  'woff',
  'woff2',
  'fnt',
  'wav',
  'mp3',
  'ogg',
  'glb',
  'gltf',
  'obj',
  'fbx',
  'blend',
  'dae',
  'ogv',
  'gdshader',
  'gdshaderinc',
  'shader',
  'glsl',
]);

function kindOfFile(extension: string): keyof ProjectStructure | null {
  if (SIDECAR_EXTENSIONS.has(extension)) {
    return null;
  }
  if (SCENE_EXTENSIONS.has(extension)) {
    return 'scenes';
  }
  if (extension === 'gd' || extension === 'cs') {
    return 'scripts';
  }
  return ASSET_EXTENSIONS.has(extension) ? 'assets' : 'other';
}

export function projectStructure(projectPath: string): ProjectStructure {
  const structure: ProjectStructure = { scenes: 0, scripts: 0, assets: 0, other: 0 };
  for (const folder of walkProject(projectPath, { inside: projectPath }).folders) {
    for (const file of folder.files) {
      const kind = file.twin ? null : kindOfFile(extensionOf(file.name));
      if (kind !== null) {
        structure[kind] += 1;
      }
    }
  }
  return structure;
}

/** Project-relative, forward slashes, sorted. The walk steps over what the engine steps over. */
export function projectFiles(projectPath: string, extensions: readonly string[]): string[] {
  return filesIn(walkProject(projectPath, { inside: projectPath }), (name) =>
    extensions.includes(extname(name).toLowerCase()),
  );
}

/** The sorted paths, relative to the walk's start, of the files [param wanted] takes that no twin stands for. */
function filesIn(walk: ReturnType<typeof walkProject>, wanted: (name: string) => boolean): string[] {
  const found: string[] = [];
  for (const folder of walk.folders) {
    for (const file of folder.files) {
      if (!file.twin && wanted(file.name)) {
        found.push(folder.folder === '' ? file.name : `${folder.folder}/${file.name}`);
      }
    }
  }
  return found.toSorted();
}

/** Naming a folder asks for it, even when the scan would leave it out. */
function leftOutItself(projectPath: string, directory: string): LeftOut | null {
  const inside = relativeWithin(projectPath, directory);
  if (inside === null || inside === '') {
    return null;
  }
  const own = leftOutsOnPath(projectPath, inside).find((left) => left.folder === inside);
  return own === undefined || own.why === 'gdharness' ? null : own;
}

/**
 * A named folder is walked even when gdharness installed it. Below it the usual steps-over apply.
 */
export function folderFiles(projectPath: string, directory: string, extensions: readonly string[]): string[] {
  if (leftOutItself(projectPath, directory) !== null) {
    return [];
  }
  return filesIn(walkProject(directory, { inside: projectPath }), (name) =>
    extensions.includes(extname(name).toLowerCase()),
  );
}

/** The topmost left-out folders, so a folder with no script it walks can say where its scripts are. */
export function steppedOverIn(projectPath: string, directory: string): LeftOut[] {
  const itself = leftOutItself(projectPath, directory);
  if (itself !== null) {
    return [{ folder: '', why: itself.why }];
  }
  const walk = walkProject(directory, { inside: projectPath });
  Array.from(walk.folders);
  return walk.leftOut.toSorted((a, b) => a.folder.localeCompare(b.folder));
}

const CARRIES_A_UID = new Set(['gd', 'shader', 'gdshader']);

/**
 * A new file has no sidecar until the engine walks the project. Answered from the directory
 * rather than by booting an engine.
 */
export function scriptsWithoutUid(projectPath: string): string[] {
  const found: string[] = [];
  for (const folder of walkProject(projectPath, { inside: projectPath }).folders) {
    for (const file of folder.files) {
      if (
        !file.twin &&
        CARRIES_A_UID.has(extensionOf(file.name)) &&
        !existsSync(join(folder.path, `${file.name}.uid`))
      ) {
        found.push(folder.folder === '' ? file.name : `${folder.folder}/${file.name}`);
      }
    }
  }
  return found.toSorted();
}

/** A headless write looks a path's uid up here. Null when there is no readable cache. */
export function pathsInUidCache(projectPath: string): Set<string> | null {
  let data: Buffer;
  try {
    data = readFileSync(join(projectPath, '.godot', 'uid_cache.bin'));
  } catch {
    return null;
  }
  const entries = uidCacheEntries(data);
  return entries === null ? null : new Set(entries.map(([, path]) => path));
}

export interface SearchOptions {
  readonly query: string;
  readonly fileTypes?: readonly string[];
  readonly within?: string;
  readonly regex: boolean;
  readonly caseSensitive: boolean;
  readonly maxResults: number;
}

interface SearchMatch {
  readonly line: number;
  readonly content: string;
  readonly match: string;
  /** Set on a line cut to [SHOWN_OF_A_LINE]: the column the shown part starts at, from 1. */
  readonly shownFrom?: number;
  /** Set on a line cut to [SHOWN_OF_A_LINE]: how long the whole line is. */
  readonly lineLength?: number;
}

/**
 * A scene keeps a tile map's cells on one line and minified JSON is one line, so a long line is cut
 * around its match.
 */
export const SHOWN_OF_A_LINE = 400;

function shownMatch(line: string, at: number, length: number, match: string, number: number): SearchMatch {
  const trimmed = line.trim();
  if (trimmed.length <= SHOWN_OF_A_LINE) {
    return { line: number, content: trimmed, match };
  }
  const room = Math.max(0, SHOWN_OF_A_LINE - length);
  const start = Math.min(Math.max(0, at - Math.floor(room / 2)), line.length - SHOWN_OF_A_LINE);
  return {
    line: number,
    content: line.slice(start, start + SHOWN_OF_A_LINE),
    match,
    shownFrom: start + 1,
    lineLength: line.length,
  };
}

export interface SearchResult {
  readonly query: string;
  readonly results: { file: string; matches: SearchMatch[] }[];
  readonly summary: {
    files_searched: number;
    files_with_matches: number;
    total_matches: number;
    truncated: boolean;
  };
  not_searched?: string[];
  /** Why nothing was searched, and that the place asked for is one the engine steps over. */
  note?: string;
}

/** Naming such a folder searches it all the same. */
function steppedOverAround(projectPath: string, place: string): { folder: string; why: string } | null {
  let at = projectPath;
  const steps = relative(projectPath, place)
    .split(sep)
    .filter((part) => part !== '');
  for (const [index, step] of steps.entries()) {
    at = join(at, step);
    if (!statSync(at).isDirectory()) {
      break;
    }
    const folder = steps.slice(0, index + 1).join('/');
    if (step.startsWith('.')) {
      return { folder: `res://${folder}/`, why: 'its name starts with a dot' };
    }
    const left = leftOutAt(projectPath, folder);
    if (left !== null) {
      return { folder: `res://${left.folder}/`, why: whyAWholeSearchSkips(left.why) };
    }
  }
  return null;
}

const SEARCH_SKIPS: Readonly<Record<LeftOut['why'], string>> = {
  gdignore: 'it holds a .gdignore',
  project: 'it holds a project.godot of its own, which makes it another project',
  gdharness: 'gdharness installed it',
  link: 'it is a link back up the tree or to nothing',
  outside: 'it is a link out of the project',
};

function whyAWholeSearchSkips(why: LeftOut['why']): string {
  return SEARCH_SKIPS[why];
}

/** A NUL in the first eight thousand bytes, as git judges. */
function isBinary(bytes: Buffer): boolean {
  return bytes.subarray(0, 8000).includes(0);
}

export interface ProjectText {
  readonly path: string;
  readonly absolute: string;
  readonly text: string;
  /** Set where the text is kept under a link's path and the real place is inside the project. */
  readonly realPath?: string;
}

/** A move of a file takes every path along, since a reference may name it by any. */
export interface Reach {
  /** [param path] with every other path to the same file, its real place included. */
  readonly pathsOf: (path: string) => readonly string[];
  readonly paths: () => Iterable<string>;
}

export interface IgnoredText extends ProjectText {
  readonly why: 'gdignore' | 'project';
  readonly folder: string;
}

/** Never text, so never opened: reading every texture for a NUL made a large walk read gigabytes. */
const BINARY_EXTENSIONS = new Set([
  ...[...ASSET_EXTENSIONS].filter(
    (extension) => !['svg', 'gltf', 'gdshader', 'gdshaderinc', 'shader', 'fnt'].includes(extension),
  ),
  'scn',
  'res',
  'zip',
  'pck',
  'exe',
  'dll',
  'so',
  'dylib',
]);

interface Reached {
  readonly name: string;
  readonly spelled: string;
  readonly absolute: string;
  readonly real: string;
  readonly twin: boolean;
}

function reachedFrom(
  start: string,
  projectPath: string,
  prefix: string,
): { files: Reached[]; leftOut: readonly LeftOut[] } {
  const walk = walkProject(start, { inside: projectPath });
  const files: Reached[] = [];
  for (const folder of walk.folders) {
    const below = folder.folder === '' ? prefix : `${prefix}${folder.folder}/`;
    for (const file of folder.files) {
      files.push({
        name: file.name,
        spelled: `${below}${file.name}`,
        absolute: join(folder.path, file.name),
        real: file.real,
        twin: file.twin,
      });
    }
  }
  return { files, leftOut: walk.leftOut };
}

function realPathOf(realProject: string, file: Reached): string | undefined {
  const inside = relativeWithin(realProject, file.real);
  if (inside === null || inside === '' || inside === file.spelled) {
    return undefined;
  }
  return `res://${inside}`;
}

function textOf(file: Reached, realPath: string | undefined): ProjectText | null {
  if (BINARY_EXTENSIONS.has(extensionOf(file.name))) {
    return null;
  }
  const bytes = bytesOf(file.absolute);
  if (bytes === null || isBinary(bytes)) {
    return null;
  }
  const text: ProjectText = {
    path: `res://${file.spelled}`,
    absolute: file.absolute,
    text: bytes.toString('utf8'),
    ...(realPath === undefined ? {} : { realPath }),
  };
  return text;
}

/** A path in another case is reached only where the file system ignores case. */
function pathNamedBy(projectPath: string, named: string, files: readonly Reached[]): Reached | undefined {
  if (!named.startsWith('res://')) {
    return undefined;
  }
  const spelled = named.slice('res://'.length);
  const real = realAsFarAsItExists(join(projectPath, ...spelled.split('/')));
  const same = files.filter((file) => file.real === real);
  const lowered = spelled.toLowerCase();
  return (
    same.find((file) => file.spelled === spelled) ??
    same.find((file) => file.spelled.toLowerCase() === lowered)
  );
}

function pathGroups(realProject: string, files: readonly Reached[]): Map<string, readonly string[]> {
  const byReal = new Map<string, string[]>();
  for (const file of files) {
    const group = byReal.get(file.real) ?? [];
    group.push(`res://${file.spelled}`);
    byReal.set(file.real, group);
  }
  const byPath = new Map<string, readonly string[]>();
  for (const [real, group] of byReal) {
    const inside = relativeWithin(realProject, real);
    const place = inside === null || inside === '' ? null : `res://${inside}`;
    if (place !== null && !group.includes(place)) {
      group.push(place);
    }
    for (const path of group) {
      byPath.set(path, group);
    }
  }
  return byPath;
}

function reachOf(realProject: string, files: readonly Reached[]): Reach {
  let groups: Map<string, readonly string[]> | null = null;
  const built = (): Map<string, readonly string[]> => {
    groups ??= pathGroups(realProject, files);
    return groups;
  };
  return {
    pathsOf: (path) => built().get(path) ?? [path],
    paths: () => built().keys(),
  };
}

/** Each real file once. None behind a link out of the project. */
export function projectTexts(projectPath: string, named: readonly string[] = []): ProjectText[] {
  return scanProject(projectPath, named).texts;
}

export function scanProject(
  projectPath: string,
  named: readonly string[] = [],
): { texts: ProjectText[]; reach: Reach } {
  const { files } = reachedFrom(projectPath, projectPath, '');
  const kept = new Map<string, Reached>();
  for (const file of files) {
    if (!file.twin) {
      kept.set(file.real, file);
    }
  }
  for (const path of named) {
    const stands = pathNamedBy(projectPath, path, files);
    if (stands !== undefined) {
      kept.set(stands.real, stands);
    }
  }
  const realProject = realAsFarAsItExists(projectPath);
  const found: ProjectText[] = [];
  for (const file of files) {
    const text = kept.get(file.real) === file ? textOf(file, realPathOf(realProject, file)) : null;
    if (text !== null) {
      found.push(text);
    }
  }
  return { texts: found, reach: reachOf(realProject, files) };
}

interface IgnoredStart {
  readonly folder: string;
  readonly why: IgnoredText['why'];
  readonly top: string;
}

interface IgnoredFound {
  readonly file: Reached;
  readonly rank: number;
  readonly start: IgnoredStart;
}

function ignoredStartsIn(
  leftOut: readonly LeftOut[],
  above: { folder: string; why: IgnoredText['why']; top: string } | null,
): IgnoredStart[] {
  const starts: IgnoredStart[] = [];
  for (const left of leftOut) {
    if (left.why !== 'gdignore' && left.why !== 'project') {
      continue;
    }
    const folder = above === null ? left.folder : `${above.folder}/${left.folder}`;
    starts.push({
      folder,
      why: above?.why ?? left.why,
      top: above?.top ?? `res://${folder}/`,
    });
  }
  return starts;
}

/** 0 for no link in the path, 1 for none below the left-out folder, else 2. */
function plainness(realProject: string, top: string, file: Reached): number {
  const folder = top.slice('res://'.length, -1);
  const realTop = realAsFarAsItExists(join(realProject, ...folder.split('/')));
  const below = file.spelled.slice(folder.length + 1);
  if (file.real !== join(realTop, ...below.split('/'))) {
    return 2;
  }
  return file.real === join(realProject, ...file.spelled.split('/')) ? 0 : 1;
}

/**
 * Copies the engine never loads, such as a mod kit's sources, still name the project's classes and
 * break on a rename. Each real file once, under the plainest path.
 */
export function ignoredTexts(projectPath: string): IgnoredText[] {
  const project = reachedFrom(projectPath, projectPath, '');
  const reached = new Set(project.files.map((file) => file.real));
  const realProject = realAsFarAsItExists(projectPath);
  const found = new Map<string, IgnoredFound>();
  const queue = ignoredStartsIn(project.leftOut, null);
  const entered = new Set<string>();
  for (const start of queue) {
    const at = join(projectPath, ...start.folder.split('/'));
    const key = `${realAsFarAsItExists(at)}\0${start.top}`;
    if (entered.has(key)) {
      continue;
    }
    entered.add(key);
    const walked = reachedFrom(at, projectPath, `${start.folder}/`);
    for (const file of walked.files.filter((one) => !one.twin && !reached.has(one.real))) {
      const rank = plainness(realProject, start.top, file);
      const known = found.get(file.real);
      if (known === undefined || rank < known.rank) {
        found.set(file.real, { file, rank, start });
      }
    }
    queue.push(...ignoredStartsIn(walked.leftOut, start));
  }
  const texts: IgnoredText[] = [];
  for (const { file, start } of found.values()) {
    const text = textOf(file, realPathOf(realProject, file));
    if (text !== null) {
      texts.push({ ...text, why: start.why, folder: start.top });
    }
  }
  return texts;
}

/** A link below a left-out folder is not among them. */
export function linksOut(projectPath: string): string[] {
  const walk = walkProject(projectPath, { inside: projectPath });
  Array.from(walk.folders);
  return walk.leftOut
    .filter((left) => left.why === 'outside')
    .map((left) => {
      const isFolder = statOf(join(projectPath, ...left.folder.split('/')))?.isDirectory() === true;
      return `res://${left.folder}${isFolder ? '/' : ''}`;
    });
}

/**
 * The text found, not the query: a search for "Item" answered `match: "Item"` on a line holding only
 * `item.gd`.
 */
function plainMatch(
  line: string,
  needle: string,
  caseSensitive: boolean,
): { text: string; at: number } | null {
  if (caseSensitive) {
    const at = line.indexOf(needle);
    return at < 0 ? null : { text: needle, at };
  }
  const lowered = line.toLowerCase();
  const at = lowered.indexOf(needle);
  if (at < 0) {
    return null;
  }
  // Lowering can change a line's length ("İ" becomes two characters), so such a line is answered as
  // lowered.
  return lowered.length === line.length
    ? { text: line.slice(at, at + needle.length), at }
    : { text: needle, at: Math.min(at, line.length) };
}

/** The engine's own refusal names flags the caller never gave and does not say a bracket wants a backslash. */
function compiledQuery(query: string, caseSensitive: boolean): RegExp {
  try {
    return new RegExp(query, caseSensitive ? '' : 'i');
  } catch (error) {
    const why = errorMessage(error).split(': ').at(-1) ?? '';
    throw new Error(
      `'${query}' is not a regular expression: ${why.charAt(0).toLowerCase()}${why.slice(1)}. With regex true, a character such as ( ) [ ] { } . * + ? | ^ $ or \\ stands for itself only after a backslash, as in \\(. Leave regex out to search for the text as written.`,
      { cause: error },
    );
  }
}

/**
 * Built from the two paths rather than by cutting a length, so a trailing separator, the other slash
 * or `..` still match. Folders compare by identity: a macOS temp folder is `/var` and `/private/var`.
 */
function stepsBelow(projectPath: string, place: string): string[] | null {
  const inside = relativeWithin(projectPath, place);
  if (inside !== null) {
    return inside === '' ? [] : inside.split('/');
  }
  const steps: string[] = [];
  for (let at = resolve(place); !sameEntry(at, projectPath); at = dirname(at)) {
    if (dirname(at) === at) {
      return null;
    }
    steps.unshift(basename(at));
  }
  return steps;
}

interface SearchRun {
  readonly options: SearchOptions;
  readonly extensions: Set<string> | null;
  readonly regex: RegExp | null;
  readonly needle: string;
  readonly result: SearchResult;
  shown: number;
  readonly notSearched: string[];
  /** So a search whose fileTypes matched none of them can say so. */
  readonly met: Set<string>;
  readonly projectPath: string;
  readonly within: string;
  readonly start: string[];
}

function resPathOf(run: SearchRun, place: string): string {
  return [...run.start, ...relative(run.within, place).split(sep)].filter((step) => step !== '').join('/');
}

/** Found or not, never by what matched: a lookahead matches the empty string. */
function matchInLine(run: SearchRun, line: string): { text: string; at: number } | null {
  if (run.regex === null) {
    return plainMatch(line, run.needle, run.options.caseSensitive);
  }
  const exec = run.regex.exec(line);
  return exec === null ? null : { text: exec[0], at: exec.index };
}

function matchesIn(run: SearchRun, bytes: Buffer): SearchMatch[] {
  const { summary } = run.result;
  const matches: SearchMatch[] = [];
  let matched = false;
  for (const [index, line] of bytes.toString('utf8').split(/\r?\n/).entries()) {
    const found = matchInLine(run, line);
    if (found === null) {
      continue;
    }
    matched = true;
    summary.total_matches += 1;
    if (run.shown >= run.options.maxResults) {
      summary.truncated = true;
      continue;
    }
    run.shown += 1;
    matches.push(shownMatch(line, found.at, found.text.length, found.text, index + 1));
  }
  if (matched) {
    summary.files_with_matches += 1;
  }
  return matches;
}

function searchFile(run: SearchRun, entryPath: string, name: string): void {
  const extension = extensionOf(name);
  if (extension !== '') {
    run.met.add(extension);
  }
  if (run.extensions !== null && !run.extensions.has(extension)) {
    return;
  }
  const bytes = bytesOf(entryPath);
  // Told by content, not an extension list: a list left out project.godot and C#.
  if (bytes === null || (run.extensions === null && isBinary(bytes))) {
    return;
  }

  run.result.summary.files_searched += 1;
  const matches = matchesIn(run, bytes);
  if (matches.length > 0) {
    run.result.results.push({ file: `res://${resPathOf(run, entryPath)}`, matches });
  }
}

/** In the editor's order, so the matches shown at the limit are the same on every file system. */
function searchDirectory(run: SearchRun, directory: string): void {
  const walk = walkProject(directory, { inside: run.projectPath });
  for (const folder of walk.folders) {
    for (const file of folder.files) {
      if (!file.twin) {
        searchFile(run, join(folder.path, file.name), file.name);
      }
    }
  }
  for (const left of walk.leftOut) {
    if (left.why !== 'gdharness') {
      run.notSearched.push(`res://${resPathOf(run, join(directory, left.folder))}/`);
    }
  }
}

function startSearch(projectPath: string, options: SearchOptions): SearchRun {
  const extensions =
    options.fileTypes === undefined
      ? null
      : new Set(options.fileTypes.map((ext) => ext.replace(/^\./, '').toLowerCase()).filter(Boolean));
  const result: SearchResult = {
    query: options.query,
    results: [],
    summary: { files_searched: 0, files_with_matches: 0, total_matches: 0, truncated: false },
  };
  const regex = options.regex ? compiledQuery(options.query, options.caseSensitive) : null;
  const needle = options.caseSensitive ? options.query : options.query.toLowerCase();
  const within = options.within ?? projectPath;
  const start = stepsBelow(projectPath, within) ?? relative(projectPath, within).split(sep);
  // The search goes on past the limit and only stops answering lines, so the summary and not_searched
  // describe the whole project. Truncated only once a match past the limit has been seen.
  return {
    options,
    extensions,
    regex,
    needle,
    result,
    shown: 0,
    notSearched: [],
    met: new Set(),
    projectPath,
    within,
    start,
  };
}

function nothingSearchedNote(run: SearchRun): string | undefined {
  if (run.extensions === null || run.result.summary.files_searched > 0) {
    return undefined;
  }
  return run.met.size === 0
    ? 'No file was searched: there is no file there to search.'
    : `No file was searched: none there has the extension ${[...run.extensions].join(', ')}. The extensions there are ${[...run.met].toSorted().join(', ')}.`;
}

export function searchProject(projectPath: string, options: SearchOptions): SearchResult {
  if (options.query === '') {
    throw new Error(
      'The query is empty, and an empty query matches every line of every file. Give the text to find.',
    );
  }
  const run = startSearch(projectPath, options);
  const { within, result } = run;
  if (statSync(within).isDirectory()) {
    searchDirectory(run, within);
  } else {
    searchFile(run, within, basename(within));
  }
  const answered = run.notSearched.length === 0 ? result : { ...result, not_searched: run.notSearched };
  const around = options.within === undefined ? null : steppedOverAround(projectPath, within);
  const notes = [
    around === null
      ? undefined
      : `${around.folder} is searched because path names it. A search of the whole project steps over it, since ${around.why}.`,
    nothingSearchedNote(run),
  ].filter((note) => note !== undefined);
  return notes.length === 0 ? answered : { ...answered, note: notes.join(' ') };
}
