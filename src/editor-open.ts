/**
 * Opening a project's editor, shared by `editor_launch open` and `gdharness editor open`,
 * so both open the same editor: same ports, console paired to its pid, and under one turn.
 */
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { alive } from './alive.js';
import { DEFAULT_DAP_PORT } from './dap_client.js';
import { HIDDEN_DESKTOP } from './desktop.js';
import { placeEmptyScriptDocs } from './doc-cache.js';
import {
  clearEditorLog,
  editorExitPath,
  editorHelperOutputPath,
  editorLogPath,
  writeEditorLogNote,
} from './editor-log.js';
import { EngineUsageError } from './errors.js';
import { type EditorPorts, editorArguments, OPENED_BY_A_SERVER, startedAs, waitFromEnv } from './launch.js';
import { freeLibraryCopiesAsync } from './library-copies.js';
import { DEFAULT_LSP_PORT } from './lsp_client.js';
import { launchOutsideTheTree } from './outside.js';
import { commandProjectRefusal, isGodotProject } from './paths.js';
import { freePort, portFromEnvOrNull } from './ports.js';
import { editorsOfProjectIn, processTree, startTimesOf } from './process-children.js';
import { type RestartNote, restartOwed, restartSettled } from './restart-note.js';
import { currentRunner, runLine } from './runner.js';
import { runtimeDirectory } from './runtime-directories.js';
import { SERVER_VERSION } from './server-version.js';
import {
  inspectProject,
  installedAddonVersion,
  installedEditorDigest,
  installedRuntimeDigest,
  installedRuntimeVersion,
  shippedEditorDigest,
  shippedRuntimeDigest,
} from './setup.js';
import { isNewer } from './update-check.js';
import { inTurnFor } from './write-turns.js';

/**
 * Long enough for an editor to save, close, start and rescan a large project. One not back by then is stuck
 * on something a person must see. A longer import sets GDHARNESS_EDITOR_RESTART_TIMEOUT_MS.
 */
export function editorRestartTimeoutMs(): number {
  return waitFromEnv('GDHARNESS_EDITOR_RESTART_TIMEOUT_MS', 90_000);
}

/** A note older than the exit wait whose writer's pid answers names a process that reused the number. */
export function restartUnderway(note: RestartNote, now = Date.now()): boolean {
  return alive(note.byPid) && now - Date.parse(note.quitAt) < editorRestartTimeoutMs() + 30_000;
}

export function editorAddonMissing(projectPath: string): { why: string; remedies: string[] } | null {
  if (!isGodotProject(projectPath)) {
    return null;
  }
  const report = inspectProject(projectPath);
  const installed = report.addons.some((addon) => addon.name === 'gdharness_editor' && addon.installed);
  if (installed && report.pluginsEnabled.includes('gdharness_editor')) {
    return null;
  }
  return {
    why: `the gdharness editor addon is not ${installed ? 'enabled' : 'installed'} in ${projectPath}`,
    remedies: installed
      ? [
          'project_settings enable_plugin with pluginName gdharness_editor enables it',
          'Or enable it under Project Settings, Plugins, in an editor opened by hand',
        ]
      : [
          `No gdharness tool installs the addon: run  ${runLine(currentRunner(), SERVER_VERSION, `setup "${projectPath}" --no-connect`)}  in a shell, which installs and enables the addons and writes no harness configuration`,
        ],
  };
}

/** Opened anyway, the editor connects and every call is then refused until an upgrade. */
export function editorAddonOfAnotherRelease(projectPath: string): { why: string; remedies: string[] } | null {
  return addonOfAnotherRelease(projectPath, 'editor', {
    onDisk: installedEditorDigest(projectPath),
    shipped: shippedEditorDigest(),
    version: installedAddonVersion(projectPath),
  });
}

/** Started anyway, the game runs and every runtime call is refused. */
export function runtimeAddonOfAnotherRelease(
  projectPath: string,
): { why: string; remedies: string[] } | null {
  return addonOfAnotherRelease(projectPath, 'runtime', {
    onDisk: installedRuntimeDigest(projectPath),
    shipped: shippedRuntimeDigest(),
    version: installedRuntimeVersion(projectPath),
  });
}

function addonOfAnotherRelease(
  projectPath: string,
  which: 'editor' | 'runtime',
  marked: { readonly onDisk: string | null; readonly shipped: string; readonly version: string | null },
): { why: string; remedies: string[] } | null {
  const { onDisk, shipped, version } = marked;
  if (onDisk === null || onDisk === shipped) {
    return null;
  }
  const addon =
    version === null || version === SERVER_VERSION
      ? `a different build of the ${which} addon from the one this ${SERVER_VERSION} server ships`
      : `the ${version} ${which} addon while this server ships ${SERVER_VERSION}`;
  return {
    why: `${projectPath} holds ${addon}`,
    remedies:
      version !== null && isNewer(version, SERVER_VERSION)
        ? [`This server is the older half: reconnect it in your harness so it spawns ${version}`]
        : [
            `Run  ${runLine(currentRunner(), SERVER_VERSION, `upgrade "${projectPath}"`)}  in a shell, which installs this server's addons, then ${which === 'editor' ? 'open' : 'start'} again`,
          ],
  };
}

/**
 * Godot serves one language server and one debug adapter port for the whole machine, so a second editor
 * on the defaults binds neither. A port named in the environment is somebody's decision and is kept.
 */
export async function portsForAnEditor(): Promise<EditorPorts> {
  const lsp = portFromEnvOrNull('GDHARNESS_LSP_PORT') ?? (await freePort(DEFAULT_LSP_PORT));
  const dap = portFromEnvOrNull('GDHARNESS_DAP_PORT') ?? (await freePort(DEFAULT_DAP_PORT));
  return { lsp, dap };
}

async function editorsOfProject(projectPath: string): Promise<number[] | undefined> {
  const tree = await processTree();
  // A process ended a moment ago can still be listed on Windows until its termination finishes.
  return tree === undefined ? undefined : editorsOfProjectIn(tree, projectPath).filter((pid) => alive(pid));
}

/** The check for a running editor goes inside the turn, so the second of two opens finds the first's editor. */
export async function inTurnToOpen<T>(projectPath: string, open: () => Promise<T>): Promise<T> {
  return await inTurnFor(projectPath, join(projectPath, '.godot', 'gdharness-editor-open'), open);
}

export interface EditorStart {
  readonly hidden: boolean;
  readonly silent: boolean;
  readonly until: number | null;
  /** Windows only: the hidden editor has a renderer, which editor_capture needs. */
  readonly draws?: boolean;
}

export interface EditorOpened {
  readonly pid: number | null;
  readonly startedAt: number | null;
  readonly error: string | null;
  readonly arguments: readonly string[];
}

/**
 * A hidden editor is on its own desktop, because the games it plays are its children and land where it is.
 * A visible one is shown without being activated, so it takes nobody's keyboard.
 */
export function editorDesktopOf(
  hidden: boolean,
  projectPath: string,
): { readonly desktop: string; readonly output: string } | { readonly noActivate: true } {
  return hidden
    ? { desktop: HIDDEN_DESKTOP, output: editorHelperOutputPath(projectPath) }
    : { noActivate: true };
}

/**
 * Starts through a launcher that exits once the editor is up, so the editor is nobody's child: the harness
 * kills a server's process tree at every reconnect. TMP and the runtime directory are passed down because a game
 * the editor plays inherits the editor's environment. OPENED_BY_A_SERVER decides who may restart the editor.
 */
export async function openEditorProcess(
  engine: string,
  projectPath: string,
  ports: EditorPorts,
  start: EditorStart,
): Promise<EditorOpened> {
  clearEditorLog(projectPath);
  await freeLibraryCopiesAsync(projectPath);
  if (start.hidden) {
    const unplaced = await placeEmptyScriptDocs(engine, projectPath);
    if (unplaced !== null) {
      console.error(
        `[SERVER] The hidden editor starts without an empty script reference cache: ${unplaced}.`,
      );
    }
  }
  const args = editorArguments(
    projectPath,
    ports,
    editorLogPath(projectPath),
    start.hidden,
    start.silent,
    process.platform,
    start.until,
    start.draws === true,
  );
  const launched = await launchOutsideTheTree({
    command: engine,
    args,
    env: {
      ...process.env,
      GDHARNESS_RUNTIME_DIR: runtimeDirectory(),
      GDHARNESS_LSP_PORT: String(ports.lsp),
      GDHARNESS_DAP_PORT: String(ports.dap),
      [OPENED_BY_A_SERVER]: '1',
    },
    exitNote: editorExitPath(projectPath),
    ...editorDesktopOf(start.hidden, projectPath),
  });
  if ('error' in launched) {
    return { pid: null, startedAt: null, error: launched.error, arguments: args };
  }
  // At once, since whoever opened it can end at any moment. Again with the start time, which tells the editor
  // from a later process holding its pid.
  writeEditorLogNote(projectPath, launched.pid);
  const startedAt = (await startTimesOf([launched.pid])).get(launched.pid) ?? null;
  if (startedAt !== null) {
    writeEditorLogNote(projectPath, launched.pid, startedAt);
  }
  return { pid: launched.pid, startedAt, error: null, arguments: args };
}

interface EditorOpenOptions {
  readonly projectPath: string;
  readonly start: EditorStart;
}

const EDITOR_OPEN_USAGE = 'gdharness editor open [project] [--hidden [--draws]] [--silent] [--until PID]';

export function editorOpenOptionsOf(args: readonly string[], cwd: string): EditorOpenOptions {
  if (args[0] !== 'open') {
    throw new EngineUsageError(
      `gdharness editor takes open, not ${args[0] ?? 'nothing'}. Usage: ${EDITOR_OPEN_USAGE}`,
    );
  }
  let named: string | undefined;
  const switches = new Set<string>();
  let until: number | null = null;
  for (let at = 1; at < args.length; at += 1) {
    const arg = args[at] ?? '';
    if (arg === '--hidden' || arg === '--draws' || arg === '--silent') {
      switches.add(arg);
    } else if (arg === '--until') {
      until = untilPidOf(args[at + 1]);
      at += 1;
    } else if (arg.startsWith('--')) {
      throw new EngineUsageError(`Unknown option ${arg}. Usage: ${EDITOR_OPEN_USAGE}`);
    } else {
      named = onlyProject(named, arg);
    }
  }
  const projectPath = resolve(cwd, named ?? '.');
  checkOpenable(projectPath, until);
  const hidden = switches.has('--hidden');
  const draws = switches.has('--draws');
  drawsNeedsHidden(draws, hidden);
  const silent = switches.has('--silent');
  return { projectPath, start: { hidden, silent: silent || hidden, until, draws } };
}

function drawsNeedsHidden(draws: boolean, hidden: boolean): void {
  if (draws && !hidden) {
    throw new EngineUsageError(`--draws is for a hidden editor. Usage: ${EDITOR_OPEN_USAGE}`);
  }
}

function onlyProject(named: string | undefined, arg: string): string {
  if (named !== undefined) {
    throw new EngineUsageError(`gdharness editor open takes one project, and was given ${named} and ${arg}.`);
  }
  return arg;
}

function untilPidOf(given: string | undefined): number {
  const value = Number(given);
  if (given === undefined || !Number.isInteger(value) || value <= 0) {
    throw new EngineUsageError(`--until takes a process id, not ${given ?? 'nothing'}.`);
  }
  return value;
}

function checkOpenable(projectPath: string, until: number | null): void {
  const refused = commandProjectRefusal(projectPath);
  if (refused !== null) {
    throw new EngineUsageError(refused);
  }
  if (until !== null && !alive(until)) {
    throw new EngineUsageError(
      `Process ${String(until)} is not running, so an editor held by it would quit at once.`,
    );
  }
}

/** An editor opened to quit with a process says under [param unheld] why nothing will close it. */
type EditorOpenOutcome =
  | { readonly opened: number; readonly unheld: string | null }
  | { readonly running: number }
  | { readonly refused: string };

const QUITS_FOLDER = 'gdharness-editor-quits';

const HOLD_LOOK_MS = 1_000;

/** Kept in step with `QUITS_FOLDER` in the editor addon's plugin.gd. */
export function editorQuitRequestPath(projectPath: string, editorPid: number): string {
  return join(projectPath, '.godot', QUITS_FOLDER, String(editorPid));
}

async function stillThe(pid: number, startedAt: number | null): Promise<boolean> {
  return alive(pid) && (startedAt === null || (await startTimesOf([pid])).get(pid) === startedAt);
}

async function editorsHeldBy(projectPath: string, until: number): Promise<number[]> {
  const tree = await processTree();
  if (tree === undefined) {
    return [];
  }
  return editorsOfProjectIn(tree, projectPath).filter(
    (pid) => alive(pid) && startedAs(tree.get(pid)?.command ?? '').until === until,
  );
}

/**
 * A process of its own outside every tree, because Godot can ask only after its own children
 * (`OS.is_process_running` answers false for other pids). Editors are found by command line at the end,
 * since a restart replaces one with another carrying the same mark. The request is rewritten while they run.
 */
export async function holdTheEditors(
  projectPath: string,
  until: number,
  startedAt: number | null,
): Promise<void> {
  for (let looked = 0; await stillThe(until, startedAt); looked += 1) {
    if (looked === 0) {
      console.log(`Holding the editors of ${projectPath} until pid ${String(until)} has gone.`);
    }
    await delay(HOLD_LOOK_MS);
  }
  const asked = new Set<number>();
  const deadline = Date.now() + editorRestartTimeoutMs();
  for (let held = await editorsHeldBy(projectPath, until); held.length > 0 && Date.now() < deadline; ) {
    mkdirSync(join(projectPath, '.godot', QUITS_FOLDER), { recursive: true });
    for (const pid of held) {
      writeFileSync(editorQuitRequestPath(projectPath, pid), `${String(until)}\n`);
      asked.add(pid);
    }
    await delay(HOLD_LOOK_MS);
    held = await editorsHeldBy(projectPath, until);
  }
  for (const pid of asked) {
    rmSync(editorQuitRequestPath(projectPath, pid), { force: true });
  }
}

/** Started outside the caller's tree, so a session ending its processes does not take the holder first. */
async function startTheHolder(
  projectPath: string,
  until: number,
  holderScript: string,
): Promise<string | null> {
  const startedAt = (await startTimesOf([until])).get(until) ?? null;
  const launched = await launchOutsideTheTree({
    command: process.execPath,
    args: [holderScript, 'editor', 'hold', projectPath, String(until), String(startedAt ?? 0)],
  });
  return 'error' in launched ? launched.error : null;
}

/**
 * An editor opened to quit with a process gets a holder started from [param holderScript], this program's
 * entry point.
 */
export async function openTheEditor(
  options: EditorOpenOptions,
  engine: string,
  holderScript: string,
): Promise<EditorOpenOutcome> {
  const { projectPath, start } = options;
  const missing = editorAddonMissing(projectPath);
  if (missing !== null) {
    return {
      refused: `${missing.why}, so an editor opened on it would never reach a server. ${missing.remedies.join('. ')}.`,
    };
  }
  const another = editorAddonOfAnotherRelease(projectPath);
  if (another !== null) {
    return {
      refused: `${another.why}, so an editor opened on it would be asked nothing but to quit. ${another.remedies.join('. ')}.`,
    };
  }
  return await inTurnToOpen(projectPath, async (): Promise<EditorOpenOutcome> => {
    const owed = restartOwed(projectPath);
    if (owed !== null && restartUnderway(owed)) {
      return {
        refused: `A restart of this project's editor is under way: gdharness server pid ${String(owed.byPid)} asked it to quit at ${owed.quitAt} and is starting it again.`,
      };
    }
    const running = await editorsOfProject(projectPath);
    if (running === undefined) {
      return {
        refused:
          'The operating system would not list its processes, so whether an editor of this project runs cannot be told.',
      };
    }
    const [first] = running;
    if (first !== undefined) {
      return { running: first };
    }
    const opened = await openEditorProcess(engine, projectPath, await portsForAnEditor(), start);
    if (opened.pid === null) {
      return { refused: `Could not start the editor: ${opened.error}` };
    }
    restartSettled(projectPath);
    const unheld = start.until === null ? null : await startTheHolder(projectPath, start.until, holderScript);
    return { opened: opened.pid, unheld };
  });
}
