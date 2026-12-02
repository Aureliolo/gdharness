/**
 * The editor's class reference cache (keyed on the exact build, so 4.7.1 and 4.7.2 share it) and the
 * project's script reference cache. An editor-mode run that finds the class cache stale rebuilds it, and one
 * that quits at once, as an import or export does, crashes when the deferred rebuild runs after teardown. A
 * missing cache is rebuilt at once and never crashes.
 */

import { createHash } from 'node:crypto';
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  readdirSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, isAbsolute, join } from 'node:path';
import process from 'node:process';
import { cacheHome } from './cache-home.js';
import { type EngineRun, howItEnded, runEngine } from './engine-run.js';
import { envValue } from './launch.js';
import { discard, scratchDirectory } from './scratch.js';

const CACHE_FILE = /^editor_doc_cache-\d+\.\d+\.res$/;

/**
 * Where the engine at [param godotPath] keeps its editor cache, as `EditorPaths` works it out:
 * `editor_data/cache` beside a self-contained executable (a `_sc_` file), else the platform's folder.
 */
export function editorCacheDirectory(
  godotPath: string,
  platform: NodeJS.Platform = process.platform,
  env: NodeJS.ProcessEnv = process.env,
  home: string = homedir(),
): string {
  const beside = dirname(godotPath);
  const bundle =
    platform === 'darwin' && basename(beside) === 'MacOS' && basename(dirname(beside)) === 'Contents'
      ? dirname(dirname(dirname(beside)))
      : null;
  for (const folder of bundle === null ? [beside] : [beside, bundle]) {
    if (existsSync(join(folder, '._sc_')) || existsSync(join(folder, '_sc_'))) {
      return join(folder, 'editor_data', 'cache');
    }
  }
  return platformCacheDirectory(platform, env, home);
}

function platformCacheDirectory(platform: NodeJS.Platform, env: NodeJS.ProcessEnv, home: string): string {
  if (platform === 'win32') {
    return join(
      envValue('LOCALAPPDATA', env) ?? envValue('TEMP', env) ?? join(home, 'AppData', 'Local'),
      'Godot',
    );
  }
  if (platform === 'darwin') {
    return join(home, 'Library', 'Caches', 'Godot');
  }
  const xdg = env['XDG_CACHE_HOME'];
  return join(xdg !== undefined && isAbsolute(xdg) ? xdg : join(home, '.cache'), 'godot');
}

export function scriptDocCachePath(projectPath: string): string {
  return join(projectPath, '.godot', 'editor', 'editor_script_doc_cache.res');
}

const EMPTY_SCRIPT_DOCS = [
  'extends SceneTree',
  '',
  '',
  'func _initialize() -> void:',
  '\tvar cache: Resource = Resource.new()',
  '\tcache.set_meta("classes", [])',
  '\tvar saved: Error = ResourceSaver.save(cache, OS.get_cmdline_user_args()[0], ResourceSaver.FLAG_COMPRESS)',
  '\tquit(0 if saved == OK else 1)',
  '',
].join('\n');

/**
 * Puts an empty script reference cache in [param projectPath] unless it has one. Answers null, or why not.
 * Without one, a hidden editor walks every script on a thread and crashes if a scan frees the file list meanwhile.
 * A hidden editor shows no reference, so an empty one is enough. It is made once per engine, in [param kept].
 */
export async function placeEmptyScriptDocs(
  godotPath: string,
  projectPath: string,
  kept: string = join(cacheHome(), 'script-docs'),
): Promise<string | null> {
  const target = scriptDocCachePath(projectPath);
  if (existsSync(target)) {
    return null;
  }
  let engine: { size: number; mtimeMs: number };
  try {
    engine = statSync(godotPath);
  } catch {
    return `the engine at ${godotPath} is not there`;
  }
  const digest = createHash('sha256')
    .update(`${godotPath}\0${String(engine.size)}\0${String(engine.mtimeMs)}`)
    .digest('hex')
    .slice(0, 16);
  const made = join(kept, `${digest}.res`);
  // A kept file of no bytes is a save cut short.
  if (!existsSync(made) || statSync(made).size === 0) {
    const scratch = scratchDirectory('script-docs');
    try {
      writeFileSync(join(scratch, 'project.godot'), 'config_version=5\n');
      writeFileSync(join(scratch, 'empty.gd'), EMPTY_SCRIPT_DOCS);
      mkdirSync(kept, { recursive: true });
      // Another server can be making the same file, so it is moved into place.
      const partial = `${made.slice(0, -4)}.${String(process.pid)}.res`;
      const ran = await runEngine(
        godotPath,
        ['--headless', '--path', scratch, '-s', 'res://empty.gd', '--', partial],
        {
          timeout: { ms: 120_000, said: 'it ran for two minutes' },
          project: projectPath,
        },
      );
      // A mid-save exit leaves a partial file that must not become the kept cache.
      if (ran.exitCode !== 0 || !existsSync(partial) || statSync(partial).size === 0) {
        rmSync(partial, { force: true });
        return `the engine did not save an empty script reference cache (${howItEnded(ran)})`;
      }
      renameSync(partial, made);
    } finally {
      discard(scratch);
    }
  }
  mkdirSync(dirname(target), { recursive: true });
  copyFileSync(made, target);
  return null;
}

export function docCachesWritten(directory: string): ReadonlyMap<string, number> {
  const written = new Map<string, number>();
  let names: string[];
  try {
    names = readdirSync(directory);
  } catch {
    return written;
  }
  for (const name of names.filter((one) => CACHE_FILE.test(one))) {
    try {
      written.set(join(directory, name), statSync(join(directory, name)).mtimeMs);
    } catch {
      // Gone between the listing and the read.
    }
  }
  return written;
}

/**
 * Null unless [param ran] crashed (or exited 0 after a crash report, as on macOS) and a class cache was
 * written between [param before] and [param after]. The caller runs again when it is not null.
 */
export function docCacheCrash(
  ran: Pick<EngineRun, 'exitCode' | 'exitSignal' | 'failure' | 'log'>,
  before: ReadonlyMap<string, number>,
  after: ReadonlyMap<string, number>,
  what: 'import' | 'export',
): string | null {
  const report = ran.log.crashReport();
  if ((ran.exitCode === 0 && ran.exitSignal === null && report === undefined) || ran.failure !== null) {
    return null;
  }
  // The cache folder is shared by every engine, so another version's write says nothing about this crash.
  // The run's banner names the version when it printed one.
  const banner = ran.log.everything().find((entry) => /^Godot Engine v\d+\.\d+/.test(entry.text));
  const own = /^Godot Engine v(\d+\.\d+)/.exec(banner?.text ?? '')?.[1];
  const rewritten = [...after].find(
    ([path, at]) =>
      before.get(path) !== at && (own === undefined || basename(path) === `editor_doc_cache-${own}.res`),
  )?.[0];
  if (rewritten === undefined) {
    return null;
  }
  const said = report === undefined ? '' : `, and its crash handler printed "${report.text}"`;
  return (
    `The first ${what} ended badly (${howItEnded(ran)}${said}) after rebuilding the editor's class reference ` +
    `cache, ${rewritten}. Godot crashes as an import or an export exits when it finds that cache ` +
    'stale, which it is whenever another build of the same minor version wrote it last, such as 4.7.1 ' +
    `beside 4.7.2, and the crashing run writes a fresh one. So the ${what} was run again, and this answer ` +
    'is from that second run.'
  );
}
