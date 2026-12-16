/**
 * What the CLI does to a project: puts the shipped addons in it, turns the editor ones on, turns
 * the runtime autoload on or off, and reads back whether all of that holds. Writes to project.godot
 * go through the engine's own operations. The addon copy is whole each time, so no old file stays.
 */

import { createHash } from 'node:crypto';
import {
  cpSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmdirSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { cachedClasses, staleAgainst } from './class-cache.js';
import { type HeadlessEngine, type HeadlessOutcome, runOperation } from './headless.js';
import { bytesOf, statOf } from './listed-reads.js';
import { VERSION_MARKER } from './project-scan.js';
import { parseProjectGodot } from './resources.js';
import { SERVER_VERSION } from './server-version.js';
import { spawnSyncHidden } from './spawn.js';
import { readString } from './tool-args.js';
import { uidTargets } from './uid-cache.js';

export const ADDONS = ['gdharness_editor', 'gdharness_runtime', 'auto_reload', 'gdharness_tests'] as const;

export const EDITOR_PLUGINS = ['gdharness_editor', 'auto_reload'] as const;

export const RUNTIME_SCRIPT = 'addons/gdharness_runtime/runtime_autoload.gd';

/**
 * The runtime's autoload names the loader gdharness ships, not the addon. `addons/` is often
 * uncommitted and left out of exports, so an entry naming its script boots with a missing script.
 * The loader lives outside `addons/` and starts the runtime only in a debug build that has it.
 */
export const RUNTIME_AUTOLOAD = {
  name: 'GdharnessRuntime',
  path: 'gdharness/loader.gd',
} as const;

/** Makes the runtime serve a `godot -s` script run, which it does not by default. Held against the addon's constant by a case. */
export const SCRIPT_RUNS_SETTING = 'gdharness/runtime/serve_script_runs';

/** The `res://` folders of non-game scenes, such as a bench, whose runs the runtime does not serve. Held against the addon's constant. */
export const QUIET_SCENES_SETTING = 'gdharness/runtime/quiet_scenes_under';

/**
 * Where the runtime listens. The command set is unauthenticated and Godot's `listen()` defaults to
 * every interface, not loopback, so the addon names this setting.
 */
export const BIND_ADDRESS_SETTING = 'gdharness/runtime/bind_address';

export const PORT_SETTING = 'gdharness/runtime/port';

/**
 * A digest of the code an editor or a game loads, written beside the version marker. The version
 * changes every release and the code mostly does not. Taken from the shipped copy, since the editor
 * writes `.uid` and import files into the addons.
 */
const DIGEST_MARKER = '.gdharness-digest';

const RUNTIME_ADDON = 'gdharness_runtime';

export const SHARE_SCRIPT = 'addons/gdharness_tests/share.gd';

function addonMarking(name: string): string {
  if (name === RUNTIME_ADDON) {
    return 'runtime_autoload.gd';
  }
  return name === 'gdharness_tests' ? 'share.gd' : 'plugin.cfg';
}

function editorAddonDigest(from: string = shippedAddonsDirectory()): string {
  return addonsDigest(EDITOR_PLUGINS, from);
}

function runtimeAddonDigest(from: string = shippedAddonsDirectory()): string {
  return addonsDigest([RUNTIME_ADDON], from);
}

function addonsDigest(names: readonly string[], from: string): string {
  const hash = createHash('sha256');
  const walk = (directory: string, relative: string): void => {
    for (const name of readdirSync(directory).toSorted()) {
      if (name === VERSION_MARKER || name === DIGEST_MARKER) {
        continue;
      }
      const path = join(directory, name);
      const inside = `${relative}/${name}`;
      if (statSync(path).isDirectory()) {
        walk(path, inside);
      } else {
        hash.update(`${inside}\n`);
        hash.update(readFileSync(path));
        hash.update('\n');
      }
    }
  };
  for (const name of names) {
    walk(join(from, name), name);
  }
  return hash.digest('hex');
}

let shippedDigest: string | undefined;
let shippedRuntime: string | undefined;

/** Taken once. Unreadable addons are a broken install, and the error says so. */
export function shippedEditorDigest(): string {
  shippedDigest ??= editorAddonDigest();
  return shippedDigest;
}

export function shippedRuntimeDigest(): string {
  shippedRuntime ??= runtimeAddonDigest();
  return shippedRuntime;
}

/** Every addon's files in [param projectPath], or null when one is missing. Marker files are left out, since an upgrade rewrites them. */
export function installedAddonsDigest(projectPath: string): string | null {
  const addons = join(projectPath, 'addons');
  return ADDONS.every((name) => existsSync(join(addons, name))) ? addonsDigest(ADDONS, addons) : null;
}

/** Whether project.godot names the shipped loader under the runtime's name, in the spelling add_autoload writes. */
export function runtimeEntryIsCurrent(projectPath: string): boolean {
  const settings = parseProjectGodot(readFileSync(join(projectPath, 'project.godot'), 'utf8'));
  const autoload = settings['autoload'];
  return (
    autoload !== undefined && readString(autoload, RUNTIME_AUTOLOAD.name) === `res://${RUNTIME_AUTOLOAD.path}`
  );
}

/** Null for a copy gdharness did not install, which carries no marker. */
export function installedEditorDigest(projectPath: string): string | null {
  return digestMarker(projectPath, ADDONS[0]);
}

/** `sameCode` is whether the editor addons came out as the code they were. `editors` is null when the process table could not be read. */
export function editorUpgradeNote(sameCode: boolean, editors: readonly number[] | null): string {
  if (sameCode) {
    return (
      '  1. Nothing for the editor: this upgrade left the editor addons the same code as before,\n' +
      '     so it gives an open editor nothing to restart for. editor_status says addonIsStale\n' +
      '     if the editor is running other code.'
    );
  }
  if (editors === null) {
    return (
      '  1. An editor of this project that is open is still running the addons it loaded at\n' +
      '     startup. Restart it with the editor_launch restart tool, which closes and reopens\n' +
      '     the window.'
    );
  }
  if (editors.length === 0) {
    return '  1. Nothing for the editor: none of this project is running, and the next one opened loads\n     these addons.';
  }
  const which =
    editors.length === 1
      ? `The open editor (pid ${editors[0]}) is`
      : `The open editors (pids ${editors.join(', ')}) are`;
  return (
    `  1. ${which} still running the addons loaded at startup. Restart with the\n` +
    '     editor_launch restart tool, which closes and reopens the window.'
  );
}

export function installedRuntimeDigest(projectPath: string): string | null {
  return digestMarker(projectPath, RUNTIME_ADDON);
}

function digestMarker(projectPath: string, addon: string): string | null {
  const marker = join(projectPath, 'addons', addon, DIGEST_MARKER);
  if (!existsSync(marker)) {
    return null;
  }
  const said = readFileSync(marker, 'utf8').trim();
  return said === '' ? null : said;
}

export function shippedAddonsDirectory(): string {
  return join(dirname(fileURLToPath(import.meta.url)), 'godot', 'addons');
}

export function shippedOperationsScript(): string {
  return join(dirname(fileURLToPath(import.meta.url)), 'godot', 'operations', 'godot_operations.gd');
}

export function shippedLoader(): string {
  return join(dirname(fileURLToPath(import.meta.url)), 'godot', 'loader', 'loader.gd');
}

/** Line endings are ignored, since git on Windows checks a file out with CRLF. */
export function loaderState(projectPath: string): 'current' | 'differs' | 'missing' {
  const copy = join(projectPath, ...RUNTIME_AUTOLOAD.path.split('/'));
  if (!existsSync(copy)) {
    return 'missing';
  }
  const lines = (path: string): string => readFileSync(path, 'utf8').replaceAll('\r\n', '\n');
  return lines(copy) === lines(shippedLoader()) ? 'current' : 'differs';
}

/**
 * Writes the loader with its `.uid` where the project has none, so a scan does not write one for a
 * file nobody there wrote. An existing `.uid` is kept, since scenes name the loader by it.
 */
export function writeLoader(projectPath: string): boolean {
  const copy = join(projectPath, ...RUNTIME_AUTOLOAD.path.split('/'));
  let changed = false;
  if (loaderState(projectPath) !== 'current') {
    mkdirSync(dirname(copy), { recursive: true });
    writeFileSync(copy, readFileSync(shippedLoader()));
    changed = true;
  }
  if (!existsSync(`${copy}.uid`)) {
    writeFileSync(`${copy}.uid`, readFileSync(`${shippedLoader()}.uid`));
    changed = true;
  }
  return changed;
}

export function removeLoader(projectPath: string): boolean {
  const copy = join(projectPath, ...RUNTIME_AUTOLOAD.path.split('/'));
  if (!existsSync(copy)) {
    return false;
  }
  rmSync(copy);
  rmSync(`${copy}.uid`, { force: true });
  const folder = dirname(copy);
  if (readdirSync(folder).length === 0) {
    rmdirSync(folder);
  }
  return true;
}

export function shippedListedRunner(): string {
  return join(dirname(fileURLToPath(import.meta.url)), 'godot', 'tests', 'listed.gd');
}

const GDUNIT4_CI_RUNNER = 'addons/gdUnit4/src/core/runners/GdUnitTestCIRunner.gd';

export function gdUnit4Unusable(projectPath: string): { missing: boolean; reason: string } | null {
  const marker = 'addons/gdUnit4/plugin.cfg';
  if (!existsSync(join(projectPath, ...marker.split('/')))) {
    return { missing: true, reason: `gdUnit4 is not installed in this project: no ${marker}` };
  }
  if (!existsSync(join(projectPath, ...GDUNIT4_CI_RUNNER.split('/')))) {
    return {
      missing: false,
      reason: `gdUnit4 in this project is older than 6.0, which the shipped runner needs: no ${GDUNIT4_CI_RUNNER}`,
    };
  }
  return null;
}

interface InstalledAddon {
  readonly name: string;
  readonly path: string;
  readonly replaced: boolean;
}

function somethingAt(path: string): boolean {
  try {
    lstatSync(path);
    return true;
  } catch {
    return false;
  }
}

/** Where an install keeps the addons it replaces until it has finished, a folder Godot does not scan. */
const PREVIOUS_FOLDER = '.gdharness-previous';

/** What a whole install replaced, to be removed. Nothing in it is restored. */
const REPLACED_FOLDER = '.gdharness-replaced';

/** An install that fails leaves the project as it found it, since half an install is current to one reader and refused by another. */
export function installAddons(
  projectPath: string,
  from: string = shippedAddonsDirectory(),
): InstalledAddon[] {
  const addons = join(projectPath, 'addons');
  const addonsExisted = somethingAt(addons);
  const previous = join(addons, PREVIOUS_FOLDER);
  restoreInterrupted(addons, previous);
  for (const name of ADDONS) {
    const source = join(from, name);
    if (!existsSync(join(source, addonMarking(name)))) {
      throw new Error(`The package holds no ${name} addon at ${source}.`);
    }
  }
  const installed: InstalledAddon[] = [];
  const taken: { readonly name: string; readonly kept: boolean }[] = [];
  try {
    for (const name of ADDONS) {
      const target = join(addons, name);
      const replaced = somethingAt(target);
      if (replaced) {
        mkdirSync(previous, { recursive: true });
        renameSync(target, join(previous, name));
      }
      taken.push({ name, kept: replaced });
      mkdirSync(addons, { recursive: true });
      cpSync(join(from, name), target, { recursive: true });
      installed.push({ name, path: target, replaced });
    }
    writeFileSync(join(addons, ADDONS[0], DIGEST_MARKER), `${editorAddonDigest(from)}\n`);
    writeFileSync(join(addons, RUNTIME_ADDON, DIGEST_MARKER), `${runtimeAddonDigest(from)}\n`);
    for (const name of ADDONS) {
      writeFileSync(join(addons, name, VERSION_MARKER), `${SERVER_VERSION}\n`);
    }
    // One rename says the install is whole, so a removal cut short after it is never undone.
    if (somethingAt(previous)) {
      renameSync(previous, join(addons, REPLACED_FOLDER));
    }
  } catch (error) {
    putBack(addons, previous, taken);
    if (!addonsExisted && existsSync(addons) && readdirSync(addons).length === 0) {
      rmdirSync(addons);
    }
    throw error;
  } finally {
    rmSync(previous, { recursive: true, force: true });
    rmSync(join(addons, REPLACED_FOLDER), { recursive: true, force: true });
  }
  return installed;
}

/** Puts back what a killed install set aside, so the next one starts from the project as it was. */
function restoreInterrupted(addons: string, previous: string): void {
  rmSync(join(addons, REPLACED_FOLDER), { recursive: true, force: true });
  if (!somethingAt(previous)) {
    return;
  }
  for (const name of readdirSync(previous)) {
    rmSync(join(addons, name), { recursive: true, force: true });
    renameSync(join(previous, name), join(addons, name));
  }
  rmSync(previous, { recursive: true, force: true });
}

function putBack(
  addons: string,
  previous: string,
  taken: readonly { readonly name: string; readonly kept: boolean }[],
): void {
  for (const { name, kept } of taken) {
    rmSync(join(addons, name), { recursive: true, force: true });
    if (kept) {
      renameSync(join(previous, name), join(addons, name));
    }
  }
}

/**
 * What the installed addons say they are, or null when none do. `addonIsStale` catches an editor
 * nobody restarted. This catches `upgrade` run while this server was running.
 */
export function installedAddonVersion(projectPath: string): string | null {
  return versionMarker(projectPath, ADDONS[0]);
}

export function installedRuntimeVersion(projectPath: string): string | null {
  return versionMarker(projectPath, RUNTIME_ADDON);
}

function versionMarker(projectPath: string, addon: string): string | null {
  const marker = join(projectPath, 'addons', addon, VERSION_MARKER);
  if (!existsSync(marker)) {
    return null;
  }
  const said = readFileSync(marker, 'utf8').trim();
  return said === '' ? null : said;
}

/** Also removes `addons/` when that leaves it empty, since setup creates it where there was none. */
export function removeAddons(projectPath: string): readonly string[] {
  const removed: string[] = [];
  for (const name of ADDONS) {
    const target = join(projectPath, 'addons', name);
    if (somethingAt(target)) {
      rmSync(target, { recursive: true, force: true });
      removed.push(target);
    }
  }
  const addons = join(projectPath, 'addons');
  if (removed.length > 0 && existsSync(addons) && readdirSync(addons).length === 0) {
    rmdirSync(addons);
    removed.push(addons);
  }
  return removed;
}

export async function disablePlugins(
  engine: HeadlessEngine,
  projectPath: string,
  names: readonly string[],
): Promise<HeadlessOutcome[]> {
  const outcomes: HeadlessOutcome[] = [];
  for (const name of names) {
    outcomes.push(await runOperation(engine, 'disable_plugin', { pluginName: name }, projectPath));
  }
  return outcomes;
}

export async function enablePlugins(
  engine: HeadlessEngine,
  projectPath: string,
  names: readonly string[],
): Promise<HeadlessOutcome[]> {
  const outcomes: HeadlessOutcome[] = [];
  for (const name of names) {
    outcomes.push(await runOperation(engine, 'enable_plugin', { pluginName: name }, projectPath));
  }
  return outcomes;
}

/**
 * Whether an entry is one gdharness may rewrite: none, the shipped loader, or the addon's own
 * script, which boots a build without `addons/` with a missing script. An entry naming the
 * project's own script is left alone. Gates exercise the script, so repointing it passes them.
 */
export function autoloadIsOurs(named: string | null): boolean {
  return named === null || named === `res://${RUNTIME_AUTOLOAD.path}` || named === `res://${RUNTIME_SCRIPT}`;
}

/** Not a global name: nothing reaches the loader by name, and the runtime it starts is its child. */
export async function setRuntime(
  engine: HeadlessEngine,
  projectPath: string,
  on: boolean,
): Promise<HeadlessOutcome> {
  if (!on) {
    const removed = await runOperation(
      engine,
      'remove_autoload',
      { name: RUNTIME_AUTOLOAD.name },
      projectPath,
    );
    if (removed.ok) {
      removeLoader(projectPath);
    }
    return removed;
  }
  writeLoader(projectPath);
  return await runOperation(
    engine,
    'add_autoload',
    { name: RUNTIME_AUTOLOAD.name, path: `res://${RUNTIME_AUTOLOAD.path}`, global: false },
    projectPath,
  );
}

interface AddonState {
  readonly name: string;
  readonly installed: boolean;
  readonly version: string | null;
  readonly current: boolean;
}

export interface ProjectReport {
  readonly projectPath: string;
  readonly addons: readonly AddonState[];
  readonly pluginsEnabled: readonly string[];
  readonly runtimeAutoload: boolean;
  /** The path and not just the fact, since a project may register the runtime through a script of its own. */
  readonly runtimeAutoloadPath: string | null;
  /**
   * An autoload that brings the runtime up under a name of the project's own, or null. Recognised
   * by path, since the name is free. Without it, registering would add a second entry beside it.
   */
  readonly runtimeLoaderAutoload: {
    readonly name: string;
    readonly path: string;
    /** A loader recognised by filename needs no file, and a gone one boots with a missing script. */
    readonly exists: boolean;
  } | null;
  readonly staleClasses: readonly string[];
  readonly classCacheExists: boolean;
  /** Files git ignores that autoloads name. Said, not failed: the project's install step may provide them. */
  readonly ignoredAutoloads: readonly { readonly name: string; readonly path: string }[];
  readonly problems: readonly string[];
}

/**
 * The autoload a project uses to bring the runtime up itself, or null. Identified by naming the
 * addon's own script in the file the entry points at, not by path or entry name, which projects
 * choose freely. The filename is only a second chance for a reference built from pieces.
 */
function loaderAmong(
  projectPath: string,
  named: ReadonlyMap<string, string>,
): { name: string; path: string; exists: boolean } | null {
  let byName: { name: string; path: string; exists: boolean } | null = null;
  for (const [entry, path] of named) {
    if (entry === RUNTIME_AUTOLOAD.name) {
      continue;
    }
    // Ours under any name: a second entry would bring the runtime up twice, and an uninstalled script is a missing one.
    if (path === RUNTIME_AUTOLOAD.path || path === RUNTIME_SCRIPT) {
      return { name: entry, path, exists: existsSync(join(projectPath, path)) };
    }
    let source: string | null = null;
    try {
      source = readFileSync(join(projectPath, path), 'utf8');
    } catch {
      // The file is gone, so only the filename identifies it. The answer says so for doctor.
    }
    if (source?.includes(RUNTIME_SCRIPT)) {
      return { name: entry, path, exists: true };
    }
    // The filename guess is for a gone file. A file that does not name the runtime script is the project's own.
    byName ??=
      source === null && path.toLowerCase().includes('gdharness')
        ? { name: entry, path, exists: false }
        : null;
  }
  return byName;
}

/** An entry naming a `uid://` is resolved through the project and left out when no file declares it. */
export function autoloadPaths(
  settings: Record<string, Record<string, unknown>>,
  projectPath: string,
): Map<string, string> {
  return readAutoloads(settings, projectPath).paths;
}

const RES_PREFIX = 'res://';

function readAutoloads(
  settings: Record<string, Record<string, unknown>>,
  projectPath: string,
): { paths: Map<string, string>; unresolved: Map<string, string> } {
  const said = new Map<string, string>();
  for (const [name, value] of Object.entries(settings['autoload'] ?? {})) {
    // A leading star is the editor's enabled marker.
    if (typeof value === 'string') {
      said.set(name, value.replace(/^\*/, ''));
    }
  }
  const targets = uidTargets(
    projectPath,
    [...said.values()].filter((value) => value.startsWith('uid://')),
  );
  const paths = new Map<string, string>();
  const unresolved = new Map<string, string>();
  for (const [name, value] of said) {
    const resolved = value.startsWith('uid://') ? targets.get(value) : value;
    if (resolved?.startsWith(RES_PREFIX)) {
      paths.set(name, resolved.slice(RES_PREFIX.length));
    } else if (value.startsWith('uid://')) {
      unresolved.set(name, value);
    }
  }
  return { paths, unresolved };
}

/**
 * Which of `wanted` are in git's index, which is what a clone gets, or null where git could not
 * say. Null rather than empty, so it does not read as every autoload lost. Run from the project root.
 */
function trackedByGit(projectPath: string, wanted: readonly string[]): Set<string> | null {
  if (wanted.length === 0) {
    return new Set();
  }
  // -z, since git otherwise quotes a path with a space or non-ASCII character and the quoted form matches nothing.
  const asked = spawnSyncHidden('git', ['ls-files', '-z', '--', ...wanted], {
    cwd: projectPath,
    encoding: 'utf8',
  });
  if (asked.status !== 0) {
    return null;
  }
  return new Set(asked.stdout.split('\0').filter(Boolean));
}

/**
 * Which of `wanted` git ignores and does not track, none where git could not say. A rule ignoring
 * a file is the project deciding the repository does not carry it, so it must not fail setup.
 */
function ignoredByGit(projectPath: string, wanted: readonly string[]): Set<string> {
  if (wanted.length === 0) {
    return new Set();
  }
  // Read whatever the exit: 1 is "none of them", and a failure prints none.
  const asked = spawnSyncHidden('git', ['check-ignore', '-z', '--stdin'], {
    cwd: projectPath,
    encoding: 'utf8',
    input: wanted.map((path) => `${path}\0`).join(''),
  });
  if (asked.error !== undefined) {
    return new Set();
  }
  return new Set(asked.stdout.split('\0').filter(Boolean));
}

function enabledPlugins(settings: Record<string, Record<string, unknown>>): string[] {
  const raw = settings['editor_plugins']?.['enabled'];
  if (typeof raw !== 'string') {
    return [];
  }
  return [...raw.matchAll(/res:\/\/addons\/([^/"]+)\/plugin\.cfg/g)]
    .map((match) => match[1] ?? '')
    .filter(Boolean);
}

/** Null for no marker, undefined when none is installed or the project has gone. A worktree just listed can vanish mid-upgrade. */
export function worktreeAddonVersion(projectPath: string): string | null | undefined {
  for (const name of ADDONS) {
    const directory = join(projectPath, 'addons', name);
    if (statOf(directory) === undefined) {
      continue;
    }
    const marker = bytesOf(join(directory, VERSION_MARKER));
    if (statOf(join(projectPath, 'project.godot')) === undefined) {
      return undefined;
    }
    const said = marker?.toString('utf8').trim() ?? '';
    return said === '' ? null : said;
  }
  return undefined;
}

/** Editor plugins and the runtime are held to their install digest, as the server holds them. The tests addon has only its version. */
function addonIsCurrent(projectPath: string, name: string, version: string | null): boolean {
  if (name === ADDONS[0] || name === ADDONS[2]) {
    return installedEditorDigest(projectPath) === shippedEditorDigest();
  }
  if (name === RUNTIME_ADDON) {
    return installedRuntimeDigest(projectPath) === shippedRuntimeDigest();
  }
  return version === SERVER_VERSION;
}

export function inspectProject(projectPath: string): ProjectReport {
  const problems: string[] = [];
  const addons = ADDONS.map((name): AddonState => {
    const state = addonState(projectPath, name);
    if (state.installed && !state.current) {
      problems.push(staleAddonProblem(name, state.version));
    }
    return state;
  });
  // One line for all missing addons, since four lines with one remedy read as four faults.
  const missing = addons.filter((addon) => !addon.installed).map((addon) => addon.name);
  if (missing.length === 1) {
    problems.unshift(`addons/${missing.join('')} is not installed. Run gdharness setup`);
  } else if (missing.length > 1) {
    problems.unshift(
      `${missing.length} addons are not installed (${missing.join(', ')}). Run gdharness setup`,
    );
  }

  const settings = parseProjectGodot(readFileSync(join(projectPath, 'project.godot'), 'utf8'));
  const pluginsEnabled = enabledPlugins(settings);
  const disabled = EDITOR_PLUGINS.filter((name) => !pluginsEnabled.includes(name));
  if (disabled.length === 1) {
    problems.push(`the ${disabled.join('')} plugin is not enabled in project.godot. Run gdharness setup`);
  } else if (disabled.length > 1) {
    problems.push(
      `the ${disabled.join(' and ')} plugins are not enabled in project.godot. Run gdharness setup`,
    );
  }
  const runtimeAutoloadPath = registeredRuntimePath(projectPath, settings);
  const autoloadProblem = runtimeAutoloadProblem(projectPath, runtimeAutoloadPath);
  if (autoloadProblem !== null) {
    problems.push(autoloadProblem);
  }
  const { runtimeLoaderAutoload, ignoredAutoloads } = checkAutoloads(projectPath, settings, addons, problems);
  // Whether the runtime is brought up at all, by entry or loader, not whether an entry has one name.
  const runtimeAutoload = runtimeAutoloadPath !== null || runtimeLoaderAutoload !== null;

  const cached = cachedClasses(projectPath);
  const staleClasses = cached === null ? [] : staleAgainst(cached, projectPath);
  if (cached === null) {
    problems.push(
      'no class cache (.godot/global_script_class_cache.cfg), so the engine knows no class_name. Run gdharness classes, or open the editor',
    );
  } else if (staleClasses.length > 0) {
    problems.push(
      `the class cache does not list ${staleClasses.join(', ')}. Run project_import refresh_classes or gdharness classes`,
    );
  }

  return {
    projectPath,
    addons,
    pluginsEnabled,
    runtimeAutoload,
    runtimeAutoloadPath,
    runtimeLoaderAutoload,
    staleClasses,
    classCacheExists: cached !== null,
    ignoredAutoloads,
    problems,
  };
}

function addonState(projectPath: string, name: string): AddonState {
  const installed = existsSync(join(projectPath, 'addons', name));
  const version = versionMarker(projectPath, name);
  const current = addonIsCurrent(projectPath, name, version);
  return { name, installed, version, current };
}

function staleAddonProblem(name: string, version: string | null): string {
  return version === SERVER_VERSION
    ? `addons/${name} is not the ${SERVER_VERSION} code this gdharness ships. Run gdharness setup`
    : `addons/${name} is ${version ?? 'of an unknown version'}, this gdharness is ${SERVER_VERSION}. Run gdharness setup`;
}

function registeredRuntimePath(
  projectPath: string,
  settings: Record<string, Record<string, unknown>>,
): string | null {
  const autoload = settings['autoload'];
  const registered = autoload === undefined ? undefined : readString(autoload, RUNTIME_AUTOLOAD.name);
  // The star is the editor's enabled marker.
  const registeredText = typeof registered === 'string' ? registered.replace(/^\*/, '') : null;
  return registeredText === null
    ? null
    : (uidTargets(projectPath, [registeredText]).get(registeredText) ?? registeredText);
}

function runtimeAutoloadProblem(projectPath: string, runtimeAutoloadPath: string | null): string | null {
  if (runtimeAutoloadPath === `res://${RUNTIME_SCRIPT}`) {
    return `the ${RUNTIME_AUTOLOAD.name} autoload names the addon's own script, which a clone or an export without addons/ boots as a missing script. Run gdharness setup to point it at res://${RUNTIME_AUTOLOAD.path}, the loader it writes`;
  }
  if (runtimeAutoloadPath === `res://${RUNTIME_AUTOLOAD.path}` && loaderState(projectPath) === 'differs') {
    return `res://${RUNTIME_AUTOLOAD.path} is not the loader this gdharness ships. Run gdharness setup to write it again`;
  }
  return null;
}

function checkAutoloads(
  projectPath: string,
  settings: Record<string, Record<string, unknown>>,
  addons: readonly AddonState[],
  problems: string[],
): {
  runtimeLoaderAutoload: ReturnType<typeof loaderAmong>;
  ignoredAutoloads: { name: string; path: string }[];
} {
  // project.godot is committed and what it names may not be. A file git ignores is said and not
  // failed, since a project ignoring it has an install step that puts it there.
  const { paths: named, unresolved } = readAutoloads(settings, projectPath);
  for (const [name, uid] of unresolved) {
    problems.push(
      `the ${name} autoload names ${uid}, which no file in this project declares, so it boots with a missing script. Restore that file, or point the autoload at one that is here`,
    );
  }
  const runtimeLoaderAutoload = loaderAmong(projectPath, named);
  const tracked = trackedByGit(projectPath, [...named.values()]);
  const untracked = [...named.values()].filter((path) => tracked !== null && !tracked.has(path));
  const ignored = ignoredByGit(projectPath, untracked);
  const ignoredAutoloads: { name: string; path: string }[] = [];
  const addonMissing = (path: string): boolean =>
    addons.some((addon) => !addon.installed && path.startsWith(`addons/${addon.name}/`));
  for (const [name, path] of named) {
    // A file not here at all is already the fault, for every entry. Our own addon is the exception,
    // since the line above already says the addon is not installed.
    if (!existsSync(join(projectPath, path))) {
      if (!addonMissing(path)) {
        problems.push(
          `the ${name} autoload names res://${path}, which is not in this project, so it boots with a missing script. Restore that file, or point the autoload at one that is here`,
        );
      }
      continue;
    }
    if (ignored.has(path)) {
      ignoredAutoloads.push({ name, path });
    } else if (tracked !== null && !tracked.has(path)) {
      problems.push(
        `the ${name} autoload names res://${path}, which git does not carry, so a clone boots with a missing script. Commit that file, or point the autoload at one the project tracks`,
      );
    }
  }
  return { runtimeLoaderAutoload, ignoredAutoloads };
}
