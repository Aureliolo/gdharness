import { existsSync, readdirSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { plainEngineOf } from './process-children.js';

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

export function scanDirectoryForGodotBinaries(directory: string, platform: NodeJS.Platform): string[] {
  return newestFirst(engineFiles(directory, platform));
}

function newestFirst(found: { path: string; mtime: number }[]): string[] {
  return found.toSorted((a, b) => b.mtime - a.mtime).map((one) => one.path);
}

function engineFiles(directory: string, platform: NodeJS.Platform): { path: string; mtime: number }[] {
  const entries = entriesIn(directory);
  if (entries === null) {
    return [];
  }

  const pattern = platform === 'win32' ? WINDOWS_ENGINE : ENGINE;
  const plain = new Set(entries.map((name) => name.toLowerCase()));

  const matches: { path: string; mtime: number }[] = [];
  for (const name of entries) {
    const bundle = platform === 'darwin' && MAC_BUNDLE.test(name);
    if (!bundle && (!pattern.test(name) || (platform !== 'win32' && NOT_AN_ENGINE.test(name)))) {
      continue;
    }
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

  return matches;
}

/** Downloads and Desktop also hold Godot one folder down, where an unpacked zip leaves it. */
function withUnpackedFolders(directory: string): string[] {
  if (!/[\\/](?:Downloads|Desktop)$/.test(directory)) {
    return [directory];
  }
  const inside = (entriesIn(directory) ?? []).filter((name) => /^godot/i.test(name));
  return [directory, ...inside.map((name) => join(directory, name))];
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
    paths.push(
      'C:\\Program Files (x86)\\Steam\\steamapps\\common\\Godot Engine\\godot.windows.opt.tools.64.exe',
    );
  } else if (platform === 'linux') {
    paths.push('/usr/bin/godot', '/usr/local/bin/godot', '/snap/bin/godot');
    if (home) {
      const steam = `${home}/.local/share/Steam/steamapps/common/Godot Engine`;
      paths.push(
        `${home}/.local/bin/godot`,
        `${steam}/godot.x11.opt.tools.64`,
        `${steam}/godot.linuxbsd.opt.tools.64`,
      );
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
      directories.push(`${home}/Applications`, `${home}/Downloads`, `${home}/Desktop`);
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
      newestFirst(withUnpackedFolders(directory).flatMap((folder) => engineFiles(folder, platform))),
    ),
  ];
}
