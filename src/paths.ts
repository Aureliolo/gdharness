import { existsSync, lstatSync, readlinkSync, realpathSync, statSync } from 'node:fs';
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { entriesOf } from './listed-reads.js';

const RESOURCE_SCHEME = 'res://';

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

export function isSameDirectory(onePath: string, otherPath: string): boolean {
  if (onePath === '' || otherPath === '') {
    return false;
  }
  return relative(realAsFarAsItExists(resolve(onePath)), realAsFarAsItExists(resolve(otherPath))) === '';
}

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

  if (step === '..' || step.startsWith(`..${sep}`) || isAbsolute(step)) {
    return null;
  }
  return step.split(sep).join('/');
}

export function isWithinRoot(rootPath: string, candidatePath: string): boolean {
  return relativeWithin(rootPath, candidatePath) !== null;
}

const KEPT_ID = /^[A-Za-z0-9_]+$/;

export function keptInside(given: string): { file: string; inner: string | undefined } {
  const at = given.indexOf('::');
  const inner = at === -1 ? '' : given.slice(at + 2);
  return KEPT_ID.test(inner) ? { file: given.slice(0, at), inner } : { file: given, inner: undefined };
}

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
  const elsewhere =
    scheme.toLowerCase() === 'user://'
      ? " A game's user:// is a directory of its own outside the project: a running game's is under userDir in editor_status runtimes and in editor_run start's runtime, where a file reader of your own reads it."
      : '';
  return `Path '${trimmed}' uses the '${scheme}' scheme, which names somewhere other than this project.${elsewhere}`;
}

function absolutePathReason(trimmed: string, withoutScheme: string, root: string): string {
  if (isAbsolute(trimmed) && isLocalFile(trimmed)) {
    return `Path '${trimmed}' names a file outside the project, and only paths inside it are taken here. Read that file with a file reader of your own, or give a path inside the project.`;
  }
  const tail = withoutScheme.split(/[\\/]+/).filter((step) => step !== '' && !step.endsWith(':'));
  const besideIt =
    isAbsolute(trimmed) &&
    isWithinRoot(realAsFarAsItExists(dirname(resolve(trimmed))), realAsFarAsItExists(root));
  const example = tail.slice(besideIt ? -1 : -2).join('/') || 'scenes/main.tscn';
  return `Path '${trimmed}' is absolute and outside the project. Give a path inside it, such as '${example}'.`;
}

function schemeRefusal(trimmed: string, withoutScheme: string): string | null {
  if (withoutScheme.startsWith('uid://')) {
    return `Path '${trimmed}' is a UID, and a file is judged here by where it is on disk, which a UID does not say. Give the file's res:// path.`;
  }
  const scheme = OTHER_SCHEME.exec(withoutScheme);
  return scheme ? otherSchemeReason(trimmed, scheme[0]) : null;
}

function colonRefusal(trimmed: string, withoutScheme: string): string | null {
  // Windows reads a colon as a drive or an alternate data stream (`script.gd:hidden`), and Godot
  // refuses one in any resource path.
  const kept = keptInside(trimmed);
  if (kept.inner !== undefined) {
    return `Path '${trimmed}' names the resource ${kept.inner} kept inside ${kept.file}, not a file. resource_edit read reads one by that path, and this argument takes a file.`;
  }
  return withoutScheme.includes(':')
    ? `Path '${trimmed}' contains ':', which no file inside a project is named with.`
    : null;
}

export function resolveWithinProject(
  projectPath: string,
  candidatePath: string,
  options: { root?: boolean; forTheEngine?: boolean } = {},
): Containment {
  const trimmed = candidatePath.trim();
  if (trimmed === '') {
    return { ok: false, reason: 'Path is empty.' };
  }

  if (trimmed.includes('\0')) {
    return { ok: false, reason: 'Path contains a null byte.' };
  }

  const root = resolve(projectPath);
  const withoutScheme = trimmed.startsWith(RESOURCE_SCHEME)
    ? trimmed.slice(RESOURCE_SCHEME.length)
    : (insideProject(root, trimmed) ?? trimmed);

  const schemeReason = schemeRefusal(trimmed, withoutScheme);
  if (schemeReason !== null) {
    return { ok: false, reason: schemeReason };
  }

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
