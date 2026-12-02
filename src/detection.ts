/**
 * Where a Godot executable might be when nothing names one.
 * Ordered: conventional install paths, then a scan of the release download directories, newest first.
 * Pure in platform and home directory, so the order is testable. The caller takes the first that answers --version.
 */

import { existsSync, readdirSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { plainEngineOf } from './process-children.js';

/**
 * `homedir()` can come back empty. Callers skip the home-relative candidates then, since a built path
 * began with the literal text "undefined" and detection failed silently.
 */
export function resolveHomeDirectory(): string {
  try {
    return homedir();
  } catch {
    return '';
  }
}

const ENGINE = /^godot(?:[_-]?v?\d[^\\/]*)?$/i;
const WINDOWS_ENGINE = /^godot(?:[_-]?v?\d[^\\/]*)?\.exe$/i;
const MAC_BUNDLE = /^godot(?:[_-]?v?\d[^\\/]*|_mono)?\.app$/i;
const NOT_AN_ENGINE =
  /\.(?:exe|zip|tpz|tar(?:\.\w+)?|7z|gz|xz|sh|png|txt|md|json|sig|sha\d*)$|export_templates/i;

/**
 * Release downloads carry a version in the name, so no fixed list names them: any entry starting
 * with the engine's name is read.
 */
export function scanDirectoryForGodotBinaries(directory: string, platform: NodeJS.Platform): string[] {
  const entries = entriesIn(directory);
  if (entries === null) {
    return [];
  }

  // Archives, export templates, installers and the other platform's build sit beside the engine and none
  // answers --version, so only a name that is the engine's own, with an optional version, is listed.
  const pattern = platform === 'win32' ? WINDOWS_ENGINE : ENGINE;
  const plain = new Set(entries.map((name) => name.toLowerCase()));

  const matches: { path: string; mtime: number }[] = [];
  for (const name of entries) {
    const bundle = platform === 'darwin' && MAC_BUNDLE.test(name);
    if (!bundle && (!pattern.test(name) || (platform !== 'win32' && NOT_AN_ENGINE.test(name)))) {
      continue;
    }
    // The plain program is tried. Its console wrapper is listed only when the plain one is absent.
    if (
      platform === 'win32' &&
      plainEngineOf(name) !== name &&
      plain.has(plainEngineOf(name).toLowerCase())
    ) {
      continue;
    }
    const binary = binaryAt(join(directory, name), bundle);
    if (binary !== null) {
      matches.push(binary);
    }
  }

  matches.sort((a, b) => b.mtime - a.mtime);
  return matches.map((m) => m.path);
}

function entriesIn(directory: string): string[] | null {
  if (!directory || !existsSync(directory)) {
    return null;
  }
  try {
    return readdirSync(directory);
  } catch {
    return null;
  }
}

function binaryAt(fullPath: string, bundle: boolean): { path: string; mtime: number } | null {
  try {
    const stat = statSync(fullPath);
    if (bundle) {
      const executable = join(fullPath, 'Contents', 'MacOS', 'Godot');
      return stat.isDirectory() && existsSync(executable) ? { path: executable, mtime: stat.mtimeMs } : null;
    }
    return stat.isFile() ? { path: fullPath, mtime: stat.mtimeMs } : null;
  } catch {
    return null;
  }
}

function conventionalPaths(platform: NodeJS.Platform, home: string): string[] {
  const paths = ['godot'];

  if (platform === 'darwin') {
    paths.push(
      '/Applications/Godot.app/Contents/MacOS/Godot',
      '/Applications/Godot_4.app/Contents/MacOS/Godot',
    );
    if (home) {
      paths.push(
        `${home}/Applications/Godot.app/Contents/MacOS/Godot`,
        `${home}/Applications/Godot_4.app/Contents/MacOS/Godot`,
        `${home}/Library/Application Support/Steam/steamapps/common/Godot Engine/Godot.app/Contents/MacOS/Godot`,
      );
    }
  } else if (platform === 'win32') {
    paths.push(
      'C:\\Program Files\\Godot\\Godot.exe',
      'C:\\Program Files (x86)\\Godot\\Godot.exe',
      'C:\\Program Files\\Godot_4\\Godot.exe',
      'C:\\Program Files (x86)\\Godot_4\\Godot.exe',
    );
    if (home) {
      paths.push(`${home}\\Godot\\Godot.exe`);
    }
  } else if (platform === 'linux') {
    paths.push('/usr/bin/godot', '/usr/local/bin/godot', '/snap/bin/godot');
    if (home) {
      paths.push(`${home}/.local/bin/godot`);
    }
  }

  return paths;
}

function downloadDirectories(platform: NodeJS.Platform, home: string): string[] {
  const directories: string[] = [];

  if (platform === 'win32') {
    directories.push(
      'C:\\Program Files\\Godot',
      'C:\\Program Files (x86)\\Godot',
      'C:\\Program Files\\Godot_4',
      'C:\\Program Files (x86)\\Godot_4',
    );
    if (home) {
      directories.push(`${home}\\Godot`, `${home}\\Downloads`, `${home}\\Desktop`);
    }
  } else if (platform === 'darwin') {
    directories.push('/Applications');
    if (home) {
      directories.push(`${home}/Applications`);
    }
  } else if (platform === 'linux') {
    directories.push('/usr/bin', '/usr/local/bin', '/snap/bin');
    if (home) {
      directories.push(`${home}/.local/bin`, `${home}/Downloads`, `${home}/Desktop`);
    }
  }

  return directories;
}

export function godotCandidates(platform: NodeJS.Platform, home: string): string[] {
  return [
    ...conventionalPaths(platform, home),
    ...downloadDirectories(platform, home).flatMap((directory) =>
      scanDirectoryForGodotBinaries(directory, platform),
    ),
  ];
}
