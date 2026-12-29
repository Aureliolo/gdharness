import {
  cpSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { homedir } from 'node:os';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import process from 'node:process';
import type { ToolResponse } from '../answer-json.js';
import { callSignal } from '../call-signal.js';
import { diedAtStartOf, startedUntilItRuns } from '../engine-run.js';
import { environmentFor, runArguments, userDataIn } from '../launch.js';
import { runtimeDirectory } from '../runtime-directories.js';
import { discard, scratchDirectory } from '../scratch.js';
import type { GodotServer } from '../server.js';
import { type OperationParams, readNonEmptyString } from '../tool-args.js';
import { bootLimits, bootOnce } from './game-check.js';
import type { RunEnvironment } from './project-checks.js';
import { foldedEntriesAnswer } from './run-output.js';
import { type ScanWait, scanWaitAnswer } from './scan-wait.js';

const USER_SCHEME = 'user://';

const ENGINE_OWN = new Set(['logs', 'shader_cache', 'vulkan']);

const MARKER = 'GDHARNESS_USER_DIR=';

const PROBE = `extends SceneTree

func _initialize() -> void:
	print("${MARKER}" + OS.get_user_data_dir())
	quit()
`;

interface Damage {
  readonly name: 'intact' | 'truncated' | 'empty' | 'flipped' | 'older';
  readonly bytes: Buffer;
}

interface Boot {
  readonly godotPath: string;
  readonly projectPath: string;
  readonly scene: string | null;
  readonly args: OperationParams;
  readonly userArgs: readonly string[];
  readonly engineArgs: readonly string[];
  readonly engineNote: string | null;
  readonly scanned: ScanWait;
  readonly asked: RunEnvironment;
}

function inUserFolder(given: string): string | null {
  const rest = given.startsWith(USER_SCHEME) ? given.slice(USER_SCHEME.length) : '';
  const parts = rest.split(/[\\/]/);
  return rest === '' || isAbsolute(rest) || parts.includes('..') || rest.includes(':') ? null : rest;
}

export function saveRefusal(args: OperationParams): string | null {
  const file = readNonEmptyString(args, 'file');
  if (file === undefined || inUserFolder(file) === null) {
    return 'save_damage takes file, the save as the game names it, such as "user://save.dat".';
  }
  const older = readNonEmptyString(args, 'older');
  if (older !== undefined && inUserFolder(older) === null && !isAbsolute(older)) {
    return `older is an absolute path or a user:// path of a save an older version wrote, not "${older}".`;
  }
  return null;
}

function flipped(bytes: Buffer): Buffer {
  const damaged = Buffer.from(bytes);
  const count = Math.min(8, damaged.length);
  for (let index = 0; index < count; index++) {
    const at = Math.floor(((index + 0.5) * damaged.length) / count);
    damaged.writeUInt8(damaged.readUInt8(at) ^ 0xff, at);
  }
  return damaged;
}

function damagesOf(save: Buffer, older: Buffer | null): Damage[] {
  return [
    { name: 'intact', bytes: save },
    { name: 'truncated', bytes: save.subarray(0, Math.floor(save.length / 2)) },
    { name: 'empty', bytes: Buffer.alloc(0) },
    { name: 'flipped', bytes: flipped(save) },
    ...(older === null ? [] : [{ name: 'older' as const, bytes: older }]),
  ];
}

function playersDataHome(): string {
  if (process.platform === 'darwin') {
    return homedir();
  }
  if (process.platform === 'win32') {
    return process.env['APPDATA'] ?? join(homedir(), 'AppData', 'Roaming');
  }
  const set = process.env['XDG_DATA_HOME'];
  return set !== undefined && isAbsolute(set) ? set : join(homedir(), '.local', 'share');
}

function environmentIn(home: string, asked: RunEnvironment): NodeJS.ProcessEnv {
  const environment = userDataIn(home, environmentFor({ ...asked, runtimeDirectory: runtimeDirectory() }));
  return process.platform === 'darwin' ? { ...environment, HOME: home } : environment;
}

function copyOfTheUserFolder(from: string, to: string): void {
  rmSync(to, { recursive: true, force: true });
  cpSync(from, to, {
    recursive: true,
    // A link in the copy would be written through to the player's own file.
    filter: (source) => !(ENGINE_OWN.has(relative(from, source)) || lstatSync(source).isSymbolicLink()),
  });
}

function read(path: string): Buffer | null {
  try {
    return statSync(path).isFile() ? readFileSync(path) : null;
  } catch {
    return null;
  }
}

export async function damageSave(server: GodotServer, boot: Boot): Promise<ToolResponse> {
  const home = realpathSync.native(scratchDirectory('save-damage'));
  try {
    return await damageSaveIn(server, boot, home);
  } finally {
    discard(home);
  }
}

type Start = (cmdArgs: string[]) => ReturnType<typeof bootOnce>;

type Saves =
  | { readonly ok: true; readonly players: string; readonly damages: readonly Damage[] }
  | { readonly ok: false; readonly reason: string; readonly solutions: string[] };

async function userFolderWithin(start: Start, projectPath: string, home: string): Promise<string | null> {
  const probe = join(home, 'user_dir.gd');
  writeFileSync(probe, PROBE);
  const { boot } = await start(['--headless', '--path', projectPath, '--script', probe]);
  const said = boot.log.everything().find((entry) => entry.text.startsWith(MARKER));
  if (said === undefined) {
    return null;
  }
  const within = relative(home, resolve(said.text.slice(MARKER.length)));
  return within === '' || within.startsWith(`..${sep}`) || isAbsolute(within) ? null : within;
}

function savesAsked(players: string, args: OperationParams): Saves {
  const at = (given: string): string => {
    const inside = inUserFolder(given);
    return inside === null ? given : join(players, inside);
  };
  const file = at(readNonEmptyString(args, 'file') ?? '');
  const save = read(file);
  if (save === null) {
    return {
      ok: false,
      reason: `No save at ${file}.`,
      solutions: [
        'Play the game and save once, then ask again',
        'Name a save that is there, as the game names it, such as user://save.dat',
      ],
    };
  }
  const older = readNonEmptyString(args, 'older');
  const olderSave = older === undefined ? null : read(at(older));
  if (older !== undefined && olderSave === null) {
    return {
      ok: false,
      reason: `No older save at ${at(older)}.`,
      solutions: ['Give older the absolute path of a save an older version of the game wrote'],
    };
  }
  return { ok: true, players: file, damages: damagesOf(save, olderSave) };
}

async function bootedOn(start: Start, cmdArgs: string[], damage: Damage) {
  const { boot, hung } = await start(cmdArgs);
  const errors = boot.log.count('error');
  const crashed = boot.neverStarted === true || boot.exitSignal !== null || boot.exitCode !== 0;
  const survived = errors > 0 ? 'errors' : 'started';
  return {
    case: damage.name,
    outcome: hung ? 'hung' : crashed ? 'crashed' : survived,
    bytes: damage.bytes.length,
    exitCode: hung || boot.neverStarted === true ? null : boot.exitCode,
    exitSignal: boot.exitSignal ?? undefined,
    errors,
    warnings: boot.log.count('warning'),
    ...foldedEntriesAnswer(boot.log),
  };
}

async function damageSaveIn(server: GodotServer, boot: Boot, home: string): Promise<ToolResponse> {
  const { godotPath, projectPath, args } = boot;
  const { frames, timeoutMs } = bootLimits(args);
  const env = environmentIn(home, boot.asked);
  const start: Start = (cmdArgs) =>
    startedUntilItRuns(
      () => bootOnce(server, godotPath, cmdArgs, env, timeoutMs),
      callSignal(),
      (one) => !one.hung && diedAtStartOf(one.boot),
    );

  const within = await userFolderWithin(start, projectPath, home);
  if (within === null) {
    return server.createErrorResponse(
      'The engine named no user:// folder that moved with its data folder, so nothing was booted on a save.',
      ['editor_run check shows whether the project boots at all'],
    );
  }
  const file = readNonEmptyString(args, 'file') ?? '';
  const players = join(playersDataHome(), within);
  const saves = savesAsked(players, args);
  if (!saves.ok) {
    return server.createErrorResponse(saves.reason, saves.solutions);
  }

  const cmdArgs = runArguments({
    projectPath,
    headless: true,
    scene: boot.scene,
    quitAfter: frames,
    userArgs: boot.userArgs,
    engineArgs: boot.engineArgs,
  });
  const copy = join(home, within);
  const damaged = join(copy, inUserFolder(file) ?? '');
  const cases: Awaited<ReturnType<typeof bootedOn>>[] = [];
  for (const damage of saves.damages) {
    callSignal()?.throwIfAborted();
    copyOfTheUserFolder(players, copy);
    mkdirSync(dirname(damaged), { recursive: true });
    writeFileSync(damaged, damage.bytes);
    cases.push(await bootedOn(start, cmdArgs, damage));
  }
  server.checks.lastCheckAt = Date.now();
  return server.jsonTextResponse({
    file,
    playersSave: saves.players,
    frames,
    engineNote: boot.engineNote ?? undefined,
    arguments: cmdArgs,
    ...scanWaitAnswer(boot.scanned),
    cases,
  });
}
