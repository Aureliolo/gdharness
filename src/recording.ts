import { randomBytes } from 'node:crypto';
import { type FSWatcher, readdirSync, rmSync, statSync, watch, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { type Change, type Held, heldAt, historyOf, keepChange, type Seen, sameHeld } from './history.js';
import { bytesOf } from './listed-reads.js';
import { resolveWithinProject } from './paths.js';
import { resourcePathOf } from './resource-paths.js';

const TRACKED =
  /\.(tscn|scn|tres|res|gd|cs|godot|cfg|import|uid|gdshader|gdshaderinc|shader|gdextension|json|md|txt|csv|tsv|xml|yaml|yml|ini|po|pot|svg|csproj|sln|translation)$/i;
const SIDECAR = /\.(uid|import)$/i;
const BUS_LAYOUT = /^[ \t]*buses\/default_bus_layout[ \t]*=[ \t]*"res:\/\/([^"]+)"/m;
const FLUSH_MARK = '.gdharness-flush-';
const FLUSH_MS = 500;
const CLOCK_SLACK_MS = 100;

interface Listing {
  readonly files: Set<string>;
  readonly folders: Set<string>;
}

interface Watch {
  readonly touched: Set<string>;
  missed: boolean;
  readonly watchers: FSWatcher[];
}

export interface Recording {
  open: number;
  readonly projectPath: string;
  readonly began: number;
  readonly before: Map<string, Held | null>;
  readonly existing: Listing;
  readonly watched: Watch;
  readonly calls: string[];
}

const recordings = new Map<string, Recording>();

const hidden = (path: string): boolean => path.startsWith('.') || path.includes('/.');

/** Every file and folder outside the dot folders, as paths from `root`. A large project has many. */
function listed(root: string): Listing {
  const files = new Set<string>();
  const folders = new Set<string>();
  const left = [''];
  for (let folder = left.pop(); folder !== undefined; folder = left.pop()) {
    for (const entry of readdirSync(`${root}/${folder}`, { withFileTypes: true })) {
      if (entry.name.startsWith('.')) {
        continue;
      }
      const path = folder === '' ? entry.name : `${folder}/${entry.name}`;
      if (entry.isDirectory()) {
        folders.add(path);
        left.push(path);
      } else {
        files.add(path);
      }
    }
  }
  return { files, folders };
}

// Linux has no recursive watch of its own, and Node's emulation of one watches every file.
function watchedProject(root: string, folders: Iterable<string>): Watch {
  const watched: Watch = { touched: new Set(), missed: false, watchers: [] };
  const recursive = process.platform !== 'linux';
  try {
    for (const folder of recursive ? [''] : ['', ...folders]) {
      const watcher = watch(join(root, folder), { recursive }, (_event, name) => {
        if (name === null) {
          watched.missed = true;
          return;
        }
        const path = name.replaceAll('\\', '/');
        watched.touched.add(folder === '' ? path : `${folder}/${path}`);
      });
      watcher.on('error', () => {
        watched.missed = true;
      });
      watched.watchers.push(watcher);
    }
  } catch {
    watched.missed = true;
  }
  return watched;
}

/** Events arrive in order, so once the mark's own has, every earlier write's has too. */
async function stopWatching(root: string, watched: Watch): Promise<void> {
  const mark = `${FLUSH_MARK}${randomBytes(4).toString('hex')}`;
  try {
    writeFileSync(join(root, mark), '');
    const until = Date.now() + FLUSH_MS;
    while (!watched.touched.has(mark) && Date.now() < until) {
      await delay(1);
    }
    watched.missed ||= !watched.touched.has(mark);
  } catch {
    watched.missed = true;
  } finally {
    for (const watcher of watched.watchers) {
      watcher.close();
    }
    rmSync(join(root, mark), { force: true });
  }
}

function hold(recording: Recording, absolute: string): void {
  const path = resourcePathOf(recording.projectPath, absolute);
  if (path === null || recording.before.has(path) || recording.watched.touched.has(path.slice(6))) {
    return;
  }
  recording.before.set(path, heldAt(absolute));
}

/** What a call writes beside what its arguments name is held by whoever is about to write it. */
export function noteWrite(...files: readonly string[]): void {
  for (const recording of recordings.values()) {
    for (const file of files) {
      hold(recording, file);
    }
  }
}

function holdNamed(recording: Recording, named: readonly string[]): void {
  const { projectPath, existing } = recording;
  const settings = bytesOf(join(projectPath, 'project.godot'))?.toString('utf8') ?? '';
  const always = [
    'project.godot',
    'export_presets.cfg',
    BUS_LAYOUT.exec(settings)?.[1] ?? 'default_bus_layout.tres',
  ];
  for (const name of [...always, ...named]) {
    const found = resolveWithinProject(projectPath, name);
    if (!found.ok) {
      continue;
    }
    const under = existing.folders.has(found.relativePath)
      ? [...existing.files].filter((file) => file.startsWith(`${found.relativePath}/`))
      : [found.relativePath, `${found.relativePath}.uid`, `${found.relativePath}.import`];
    for (const file of under) {
      hold(recording, join(projectPath, file));
    }
  }
}

/** Calls that overlap on one project are kept as one change, since their writes cannot be told apart. */
export function beginRecording(projectPath: string, call: string, named: readonly string[]): Recording {
  const key = historyOf(projectPath);
  let recording = recordings.get(key);
  if (recording === undefined) {
    const began = Date.now();
    const existing = listed(projectPath);
    const watched = watchedProject(projectPath, existing.folders);
    recording = { open: 0, projectPath, began, before: new Map(), existing, watched, calls: [] };
    recordings.set(key, recording);
  }
  holdNamed(recording, named);
  recording.open += 1;
  recording.calls.push(call);
  return recording;
}

/** A file or folder the watch named, as the files it stands for. */
function filesBehind(recording: Recording, path: string): string[] {
  const absolute = join(recording.projectPath, path);
  const { folders, files } = recording.existing;
  const found = statSync(absolute, { throwIfNoEntry: false });
  if (found?.isDirectory()) {
    return folders.has(path) ? [] : [...listed(absolute).files].map((file) => `${path}/${file}`);
  }
  if (found === undefined && folders.has(path)) {
    return [...files].filter((file) => file.startsWith(`${path}/`));
  }
  // Windows also reports a file that was only read.
  const untouched =
    found !== undefined &&
    files.has(path) &&
    Math.max(found.mtimeMs, found.ctimeMs) < recording.began - CLOCK_SLACK_MS;
  return untouched ? [] : [path];
}

function seen(recording: Recording): Seen[] {
  const paths = new Set(recording.before.keys());
  for (const name of recording.watched.touched) {
    if (!hidden(name)) {
      for (const file of filesBehind(recording, name).filter((one) => TRACKED.test(one))) {
        paths.add(`res://${file}`);
      }
    }
  }
  const changed: Seen[] = [];
  for (const path of paths) {
    const relativePath = path.slice(6);
    const after = heldAt(join(recording.projectPath, relativePath));
    const held = recording.before.get(path);
    const before = held === undefined && !recording.existing.files.has(relativePath) ? null : held;
    if (before === undefined || !sameHeld(before, after)) {
      changed.push({ path, before, after });
    }
  }
  const all = new Set(changed.map((file) => file.path));
  const sidecarsAlone = recording.calls.some((call) => call.startsWith('project_import '));
  // The engine rewrites sidecars on its own while a call runs, and that is not the call's change.
  return changed
    .filter(({ path }) => sidecarsAlone || !SIDECAR.test(path) || all.has(path.replace(SIDECAR, '')))
    .toSorted((a, b) => (a.path < b.path ? -1 : 1));
}

export async function endRecording(recording: Recording): Promise<Change | null> {
  recording.open -= 1;
  if (recording.open > 0) {
    return null;
  }
  recordings.delete(historyOf(recording.projectPath));
  await stopWatching(recording.projectPath, recording.watched);
  const made = { call: recording.calls.join(', '), missed: recording.watched.missed };
  return keepChange(recording.projectPath, made, seen(recording));
}
