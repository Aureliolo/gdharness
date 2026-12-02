import { existsSync, lstatSync, readlinkSync, realpathSync, statSync } from 'node:fs';
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { entriesOf } from './listed-reads.js';

/**
 * Tool-argument paths. Only `projectPath` and `directory` may lie outside the project. Containment is
 * judged by `relative`, since a `..` substring test refuses `archive..old.gd` and misses
 * `C:\Windows\win.ini`. Symlinks are not followed, since the file may not exist yet.
 */

const RESOURCE_SCHEME = 'res://';

/**
 * Anything else of the form `scheme://`. Two or more characters before the colon, so `C://Windows`
 * is judged as the absolute path it is.
 */
const OTHER_SCHEME = /^[a-zA-Z][a-zA-Z\d+.-]+:\/\//;

type Containment =
  | {
      readonly ok: true;
      readonly absolutePath: string;
      readonly relativePath: string;
    }
  | {
      readonly ok: false;
      readonly reason: string;
      readonly link?: string;
      readonly reached?: boolean;
      readonly outside?: true;
    };

/**
 * [param path] with the links in whatever part of it exists resolved, and the rest as written.
 * Resolved only when the whole path exists, so a key is stable when a file comes or goes under a
 * link (macOS `/var`, a Windows 8.3 short name). A breakpoint is held under the script's real path.
 */
export function realAsFarAsItExists(path: string): string {
  const missing: string[] = [];
  let at = path;
  for (;;) {
    try {
      return join(realpathSync.native(at), ...missing);
    } catch {
      const parent = dirname(at);
      if (parent === at) {
        return path;
      }
      missing.unshift(basename(at));
      at = parent;
    }
  }
}

/**
 * The entry of [param names] that [param step], a Windows 8.3 short name in [param folder], stands
 * for. A step that is a link itself is left, since its real name is its target's.
 */
function longNameOfShort(folder: string, step: string, names: readonly string[]): string | undefined {
  if (!step.includes('~')) {
    return undefined;
  }
  try {
    if (lstatSync(join(folder, step)).isSymbolicLink()) {
      return undefined;
    }
    const real = realpathSync.native(join(folder, step));
    const name = basename(real);
    return relative(realpathSync.native(folder), dirname(real)) === '' && names.includes(name)
      ? name
      : undefined;
  } catch {
    return undefined;
  }
}

/**
 * [param relativePath] as the folders under [param root] list its steps, in the disk's case,
 * matching ignoring case or an 8.3 short name. A step with no or several matches keeps its
 * spelling. No link is followed, since the engine loads scripts by the path through the link.
 */
export function listedSpelling(root: string, relativePath: string): string {
  const steps = relativePath.split('/');
  const spelt: string[] = [];
  for (const [index, step] of steps.entries()) {
    let names: string[];
    try {
      names = entriesOf(join(root, ...spelt)).map((entry) => entry.name);
    } catch {
      names = [];
    }
    const lower = step.toLowerCase();
    const same = names.filter((name) => name.toLowerCase() === lower);
    const found = names.includes(step)
      ? step
      : same.length === 1
        ? same[0]
        : longNameOfShort(join(root, ...spelt), step, names);
    if (found === undefined) {
      return [...spelt, ...steps.slice(index)].join('/');
    }
    spelt.push(found);
  }
  return spelt.join('/');
}

const MOST_LINKS = 40;

function linkTarget(at: string): string | null {
  try {
    return lstatSync(at).isSymbolicLink() ? readlinkSync(at) : null;
  } catch {
    return null;
  }
}

/**
 * Where [param path] leads: `realAsFarAsItExists`, except that a climb stopping at a link goes on
 * from the link's target, which `realpath` cannot do once the target is gone. A write through such
 * a link makes the file at its target. After [constant MOST_LINKS] the path is taken as a ring.
 */
function whereItLeads(path: string): string {
  let current = resolve(path);
  for (let followed = 0; followed < MOST_LINKS; followed++) {
    const missing: string[] = [];
    let at = current;
    let existing: string | null = null;
    while (existing === null) {
      try {
        existing = realpathSync.native(at);
      } catch {
        const parent = dirname(at);
        if (parent === at) {
          return realAsFarAsItExists(resolve(path));
        }
        missing.unshift(basename(at));
        at = parent;
      }
    }
    const [first, ...rest] = missing;
    if (first === undefined) {
      return existing;
    }
    const link = join(existing, first);
    const target = linkTarget(link);
    if (target === null) {
      return join(link, ...rest);
    }
    current = join(resolve(dirname(link), target), ...rest);
  }
  return realAsFarAsItExists(resolve(path));
}

/**
 * The link [param absolute] goes out of the project by, as a `res://` path with a closing slash for
 * a folder: the shortest leading part whose real place lies outside. Null where no part leaves.
 */
export function linkOutOf(projectPath: string, absolute: string): string | null {
  const written = relativeWithin(projectPath, absolute);
  if (written === null || written === '') {
    return null;
  }
  const realProject = realAsFarAsItExists(resolve(projectPath));
  const steps = written.split('/');
  for (const [index] of steps.entries()) {
    const part = join(projectPath, ...steps.slice(0, index + 1));
    if (relativeWithin(realProject, whereItLeads(part)) === null) {
      return `res://${steps.slice(0, index + 1).join('/')}${isFolderAt(part, index < steps.length - 1) ? '/' : ''}`;
    }
  }
  return null;
}

/**
 * Whether the link [param part] names a folder. A link whose target is gone cannot say, so a name
 * without an extension is read as a folder.
 */
function isFolderAt(part: string, hasMore: boolean): boolean {
  if (hasMore) {
    return true;
  }
  let found: ReturnType<typeof statSync>;
  try {
    found = statSync(part, { throwIfNoEntry: false });
  } catch {
    found = undefined;
  }
  return found === undefined ? !/.\.[^.]+$/.test(basename(part)) : found.isDirectory();
}

/**
 * Whether two paths name the same directory, by `relative`, since Godot's `C:/Users/x/game/` and
 * the config's `C:\Users\x\game` differ in separators and case. Symlinks are resolved first, since
 * the engine reports macOS `/var/folders` as `/private/var/folders`.
 */
export function isSameDirectory(onePath: string, otherPath: string): boolean {
  if (onePath === '' || otherPath === '') {
    return false;
  }
  return relative(realAsFarAsItExists(resolve(onePath)), realAsFarAsItExists(resolve(otherPath))) === '';
}

/** Whether two stats name one entry. Both are read as bigints, since file ids pass 2^53. */
export function sameIdentity(
  one: { ino: bigint; dev: bigint },
  other: { ino: bigint; dev: bigint },
): boolean {
  return one.ino === other.ino && one.dev === other.dev;
}

export function sameEntry(one: string, other: string): boolean {
  try {
    return sameIdentity(statSync(one, { bigint: true }), statSync(other, { bigint: true }));
  } catch {
    return false;
  }
}

export function relativeWithin(rootPath: string, candidatePath: string): string | null {
  const step = relative(resolve(rootPath), resolve(candidatePath));

  // `..` alone or followed by a separator climbs out. `..config` does not. An absolute answer means
  // another drive or share.
  if (step === '..' || step.startsWith(`..${sep}`) || isAbsolute(step)) {
    return null;
  }
  return step.split(sep).join('/');
}

export function isWithinRoot(rootPath: string, candidatePath: string): boolean {
  return relativeWithin(rootPath, candidatePath) !== null;
}

const KEPT_ID = /^[A-Za-z0-9_]+$/;

/**
 * A path naming a resource kept inside a file, as a read answers a property holding one
 * (`res://hero.tscn::Animation_jump`): the file and the id.
 */
export function keptInside(given: string): { file: string; inner: string | undefined } {
  const at = given.indexOf('::');
  const inner = at === -1 ? '' : given.slice(at + 2);
  return KEPT_ID.test(inner) ? { file: given.slice(0, at), inner } : { file: given, inner: undefined };
}

/**
 * Why [param projectPath] holds no Godot project, or null when it holds one. A project is a
 * project.godot file, and a folder of that name is not one.
 */
export function notAGodotProject(projectPath: string): string | null {
  let found: ReturnType<typeof statSync>;
  try {
    found = statSync(join(projectPath, 'project.godot'), { throwIfNoEntry: false });
  } catch (error) {
    return `has a project.godot that cannot be read (${error instanceof Error ? error.message : String(error)})`;
  }
  if (found === undefined) {
    return 'holds no project.godot';
  }
  return found.isFile() ? null : 'holds a folder named project.godot where the project file belongs';
}

export function isGodotProject(projectPath: string): boolean {
  return notAGodotProject(projectPath) === null;
}

export function commandProjectRefusal(projectPath: string): string | null {
  const why = notAGodotProject(projectPath);
  return why === null
    ? null
    : `Not a Godot project: ${projectPath} ${why}. Run from the project directory, or name it on the command line.`;
}

/**
 * Whether [param path] is a file on this machine's own disks. A network path is not asked, since a
 * dead share holds the call until the network gives up.
 */
function isLocalFile(path: string): boolean {
  if (/^[\\/]{2}/.test(path)) {
    return false;
  }
  try {
    return statSync(path, { throwIfNoEntry: false })?.isFile() ?? false;
  } catch {
    return false;
  }
}

/**
 * [param candidate], absolute, as a project-relative path with forward slashes, or null when not
 * inside [param root]. A spelling that is text-wise elsewhere is judged again with links resolved
 * in both. Where [param namesInAnyCase] the path takes the folders' spelling.
 */
export function insideProject(
  root: string,
  candidate: string,
  namesInAnyCase: boolean = process.platform === 'win32' || process.platform === 'darwin',
): string | null {
  if (!isAbsolute(candidate)) {
    return null;
  }
  const written = relativeWithin(root, candidate);
  return (
    (written === null || !namesInAnyCase ? written : listedSpelling(realAsFarAsItExists(root), written)) ??
    belowTheProjectByAnotherName(root, candidate) ??
    relativeWithin(realAsFarAsItExists(root), realAsFarAsItExists(resolve(candidate)))
  );
}

/**
 * [param candidate] below [param root], where its leading part names the project another way (a
 * link, a short name, a macOS /private path), or null. The shortest such part is the project. The
 * rest keeps its steps, so a link on it is still seen.
 */
function belowTheProjectByAnotherName(root: string, candidate: string): string | null {
  const realRoot = realAsFarAsItExists(root);
  const steps: string[] = [];
  const ancestors: string[] = [];
  let at = resolve(candidate);
  for (let parent = dirname(at); parent !== at; parent = dirname(at)) {
    steps.unshift(basename(at));
    at = parent;
    ancestors.unshift(at);
  }
  const found = ancestors.findIndex((ancestor) => relative(realAsFarAsItExists(ancestor), realRoot) === '');
  return found === -1 ? null : listedSpelling(realRoot, steps.slice(found).join('/'));
}

function otherSchemeReason(trimmed: string, scheme: string): string {
  // Said for user:// above all, which is where a game writes its saves and settings.
  const elsewhere =
    scheme.toLowerCase() === 'user://'
      ? " A game's user:// is a directory of its own outside the project: a running game's is under userDir in editor_status runtimes and in editor_run start's runtime, where a file reader of your own reads it."
      : '';
  return `Path '${trimmed}' uses the '${scheme}' scheme, which names somewhere other than this project.${elsewhere}`;
}

function absolutePathReason(trimmed: string, withoutScheme: string, root: string): string {
  // A file that is there is one the caller meant, such as a save under user://, so an example made
  // of its path's end would name a project file that is not.
  if (isAbsolute(trimmed) && isLocalFile(trimmed)) {
    return `Path '${trimmed}' names a file outside the project, and only paths inside it are taken here. Read that file with a file reader of your own, or give a path inside the project.`;
  }
  // The example is the end of the path given, so a build output is offered a build path. A file
  // beside or above the project keeps only its name, since its folder holds the project. Links are
  // resolved in both: a macOS temporary directory under /var holds a project under /private/var.
  const tail = withoutScheme.split(/[\\/]+/).filter((step) => step !== '' && !step.endsWith(':'));
  const besideIt =
    isAbsolute(trimmed) &&
    isWithinRoot(realAsFarAsItExists(dirname(resolve(trimmed))), realAsFarAsItExists(root));
  const example = tail.slice(besideIt ? -1 : -2).join('/') || 'scenes/main.tscn';
  return `Path '${trimmed}' is absolute and outside the project. Give a path inside it, such as '${example}'.`;
}

function schemeRefusal(trimmed: string, withoutScheme: string): string | null {
  // A UID's place on disk is known only to the engine that resolves it, so containment cannot be
  // answered for one here.
  if (withoutScheme.startsWith('uid://')) {
    return `Path '${trimmed}' is a UID, and a file is judged here by where it is on disk, which a UID does not say. Give the file's res:// path.`;
  }
  const scheme = OTHER_SCHEME.exec(withoutScheme);
  return scheme ? otherSchemeReason(trimmed, scheme[0]) : null;
}

function colonRefusal(trimmed: string, withoutScheme: string): string | null {
  // Windows reads a colon as a drive (`C:name` is relative to its current directory) or an
  // alternate data stream (`script.gd:hidden`), and Godot refuses one in any resource path, so
  // nothing in a project is spelled with it.
  const kept = keptInside(trimmed);
  if (kept.inner !== undefined) {
    return `Path '${trimmed}' names the resource ${kept.inner} kept inside ${kept.file}, not a file. resource_edit read reads one by that path, and this argument takes a file.`;
  }
  return withoutScheme.includes(':')
    ? `Path '${trimmed}' contains ':', which no file inside a project is named with.`
    : null;
}

/**
 * A caller path read as a location inside the project: with or without `res://`, or absolute inside
 * it. Other absolute paths are refused, a leading `/` or `\` included: as the root, `/etc/passwd`
 * would pass. The project directory is refused unless [param options] allows it.
 */
export function resolveWithinProject(
  projectPath: string,
  candidatePath: string,
  options: { root?: boolean; forTheEngine?: boolean } = {},
): Containment {
  const trimmed = candidatePath.trim();
  if (trimmed === '') {
    return { ok: false, reason: 'Path is empty.' };
  }

  // Node throws on a null byte at the point of use rather than where it arrived.
  if (trimmed.includes('\0')) {
    return { ok: false, reason: 'Path contains a null byte.' };
  }

  const root = resolve(projectPath);
  // Made relative before anything else reads it, since a Windows drive colon is refused below as
  // the stream marker.
  const withoutScheme = trimmed.startsWith(RESOURCE_SCHEME)
    ? trimmed.slice(RESOURCE_SCHEME.length)
    : (insideProject(root, trimmed) ?? trimmed);

  const schemeReason = schemeRefusal(trimmed, withoutScheme);
  if (schemeReason !== null) {
    return { ok: false, reason: schemeReason };
  }

  // Refused here, since the containment check below would accept a leading separator where
  // node:path does not read it as absolute.
  if (withoutScheme.startsWith('/') || withoutScheme.startsWith('\\') || isAbsolute(withoutScheme)) {
    return { ok: false, reason: absolutePathReason(trimmed, withoutScheme, root), outside: true };
  }

  const colonReason = colonRefusal(trimmed, withoutScheme);
  if (colonReason !== null) {
    return { ok: false, reason: colonReason };
  }

  const absolutePath = resolve(root, withoutScheme);

  if (!isWithinRoot(root, absolutePath)) {
    return { ok: false, reason: `Path '${trimmed}' resolves outside the project directory.`, outside: true };
  }

  const relativePath = relative(root, absolutePath).split(sep).join('/');
  if (relativePath === '' && options.root !== true) {
    return { ok: false, reason: `Path '${trimmed}' is the project directory itself, not a file in it.` };
  }

  if (
    options.forTheEngine !== true &&
    relativeWithin(realAsFarAsItExists(root), whereItLeads(absolutePath)) === null
  ) {
    const link = linkOutOf(root, absolutePath) ?? `res://${relativePath}`;
    return {
      ok: false,
      reason: `Path '${trimmed}' leads out of the project through the link ${link}, and only what is inside the project is taken here.`,
      link,
      reached: existsSync(absolutePath),
    };
  }

  return { ok: true, absolutePath, relativePath };
}

export type ExportedBuild =
  | { readonly ok: true; readonly absolutePath: string; readonly shownAs: string }
  | { readonly ok: false; readonly reason: string };

function fileOutsideTheProject(at: string, given: string): ExportedBuild {
  if (/^[\\/]{2}/.test(at)) {
    return {
      ok: false,
      reason: `${at} is a network or device path, which is not read here. Give a path on a local disk.`,
    };
  }
  // Windows reads a colon after the drive as a stream or a drive-relative name. Elsewhere it is an
  // ordinary character.
  if (process.platform === 'win32' && at.replace(/^[A-Za-z]:/, '').includes(':')) {
    return {
      ok: false,
      reason: `Path '${given}' contains ':', which Windows reads as a stream or a drive-relative name, not a file to start.`,
    };
  }
  let real: string;
  try {
    real = realpathSync.native(at);
  } catch {
    return { ok: false, reason: `There is no file at ${at} to start. Give the absolute path of the build.` };
  }
  return statSync(real).isFile()
    ? { ok: true, absolutePath: real, shownAs: real.split(sep).join('/') }
    : { ok: false, reason: `${at} is not a file, so there is nothing to start.` };
}

/**
 * An exported build to start: a file inside the project, judged as every file inside it is, or an
 * existing file anywhere else. A path the project's rule refuses only for lying outside is taken
 * when the file is there.
 */
export function exportedBuild(projectPath: string, candidatePath: string): ExportedBuild {
  const trimmed = candidatePath.trim();
  const found = resolveWithinProject(projectPath, trimmed);
  const at = resolve(projectPath, trimmed);
  const outside =
    !found.ok &&
    found.outside === true &&
    !trimmed.startsWith(RESOURCE_SCHEME) &&
    !isWithinRoot(resolve(projectPath), at) &&
    !(process.platform === 'win32' && /^[\\/](?![\\/])/.test(trimmed));
  if (outside) {
    return fileOutsideTheProject(at, trimmed);
  }
  if (!found.ok) {
    return found;
  }
  let real: string;
  try {
    real = realpathSync.native(found.absolutePath);
  } catch {
    return {
      ok: false,
      reason: `There is no ${found.relativePath} in the project to start: export the build first, with project_export run.`,
    };
  }
  return statSync(real).isFile()
    ? { ok: true, absolutePath: real, shownAs: found.relativePath }
    : { ok: false, reason: `${found.relativePath} is not a file, so there is nothing to start.` };
}
