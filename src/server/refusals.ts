/** Refusal wording shared by several jobs. */

import { existsSync, statSync } from 'node:fs';
import { basename, dirname, extname, isAbsolute, join, relative } from 'node:path';
import { isWithinRoot, realAsFarAsItExists, relativeWithin } from '../paths.js';

/**
 * Why [param path] may not be written, or null when it may. [param rule] names the argument, the
 * extensions it may end in and every file the write makes, which can be more than the one named.
 */
export function writtenFileRefusal(
  path: string,
  rule: {
    readonly named: string;
    readonly what: string;
    readonly extensions: readonly string[];
    readonly projects: readonly string[];
    readonly writes: (where: string) => readonly string[];
  },
): string | null {
  const { named: argument, what } = rule;
  const whatOpening = `${what.charAt(0).toUpperCase()}${what.slice(1)}`;
  if (/^(res|user):\/\//.test(path)) {
    return `${argument} ${path} is a Godot path. ${whatOpening} is saved outside the project, at an absolute path on this machine.`;
  }
  if (!isAbsolute(path)) {
    return `${argument} ${path} is not absolute. Name the whole path, so where it is written does not depend on this server's directory.`;
  }
  if (!rule.extensions.includes(extname(path).toLowerCase())) {
    return `${argument} ${path} does not end in ${rule.extensions.join(' or ')}, which is what ${what} is.`;
  }
  const directory = realAsFarAsItExists(dirname(path));
  if (!existsSync(directory)) {
    return `${argument}'s directory ${dirname(path)} does not exist. ${whatOpening} creates no directories.`;
  }
  if (!isDirectory(directory)) {
    return `${argument}'s directory ${dirname(path)} is a file, not a directory. Name a path in a folder that exists.`;
  }
  const where = join(directory, basename(path));
  const inside = rule.projects.find(
    (project) => project !== '' && isWithinRoot(realAsFarAsItExists(project), where),
  );
  if (inside !== undefined) {
    return `${argument} ${path} is inside the project at ${inside}. ${whatOpening} is saved outside it, so it never becomes part of the game.`;
  }
  const taken = rule.writes(where).find((file) => existsSync(file));
  if (taken !== undefined) {
    return taken === where
      ? `${argument} ${path} already exists. ${whatOpening} is not written over a file. Name a new one.`
      : `${argument} ${path} would write ${taken}, which already exists. ${whatOpening} is not written over a file. Name a new one.`;
  }
  return null;
}

export function withRemedyBehindALink(
  refused: { reason: string; reached?: boolean },
  remedy: string,
): string {
  return refused.reached === true ? `${refused.reason} ${remedy}` : refused.reason;
}

/**
 * A file under the project as the project spells it. A path under the real root keeps its own
 * steps. Any other is resolved on both sides, since macOS /var/folders is really /private/var.
 */
export function projectSpelling(projectPath: string, absolutePath: string): string {
  const root = realAsFarAsItExists(projectPath);
  const within = relativeWithin(root, absolutePath);
  if (within !== null) {
    return `res://${within}`;
  }
  return `res://${relative(root, realAsFarAsItExists(absolutePath)).replaceAll('\\', '/')}`;
}

export const PATH_SOLUTIONS = [
  'Give the path relative to the project, such as "scenes/main.tscn" or "res://scenes/main.tscn"',
  'Point projectPath at the project the file belongs to',
];

export const SLOTS_BUSY_SOLUTIONS = [
  'Ask again once a slot is free: a gdharness test run gives each slot back as its engine ends',
  'A runtimeWaitMs above a minute waits that long for a slot',
];

export function isDirectory(path: string): boolean {
  try {
    return statSync(path).isDirectory();
  } catch {
    return false;
  }
}
