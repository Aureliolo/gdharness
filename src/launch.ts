/**
 * How the game is started: the decision to open a window and the engine's argument list. Both are
 * pure so tests can assert them, since a spawned process's argv shows in no tool's response.
 */

import { EngineUsageError } from './errors.js';

export function wholeFlag(value: string | undefined, flag: string): number | null {
  if (value === undefined) {
    return null;
  }
  const number = Number(value);
  if (!Number.isInteger(number) || number < 1) {
    throw new EngineUsageError(`${flag} takes a whole number above 0, not ${value}.`);
  }
  return number;
}

/**
 * An environment variable's value, with the empty string read as unset. A shell exports "not
 * configured" as an empty value.
 */
export function envValue(name: string, variables: NodeJS.ProcessEnv = process.env): string | undefined {
  const value = variables[name];
  return value === undefined || value === '' ? undefined : value;
}

/**
 * Whole digits only, since `parseInt` reads `1e5` as 1 and `90s` as 90, a wait that gives up at
 * once.
 */
export function waitFromEnv(variable: string, fallback: number): number {
  const text = envValue(variable)?.trim() ?? '';
  const override = /^\d+$/.test(text) ? Number(text) : 0;
  return Number.isSafeInteger(override) && override > 0 ? override : fallback;
}

interface LaunchHost {
  readonly platform: NodeJS.Platform;
  readonly variables: NodeJS.ProcessEnv;
}

/**
 * Whether to launch the game without a window. A headless Godot cannot serve capture_screenshot,
 * capture_viewport or input injection. Left to itself this follows the display, so CI stays
 * headless and a desktop gets the visual tools. An explicit true or false overrides it.
 */
export function resolveHeadless(requested: unknown, host: LaunchHost): boolean {
  if (typeof requested === 'boolean') {
    return requested;
  }
  if (host.platform === 'win32' || host.platform === 'darwin') {
    return false;
  }
  // Through envValue because an empty display variable means no display: a bare `??` would read
  // `DISPLAY=""` as a desktop.
  return (
    envValue('DISPLAY', host.variables) === undefined &&
    envValue('WAYLAND_DISPLAY', host.variables) === undefined
  );
}

export interface RunOptions {
  readonly projectPath: string | null;
  readonly headless: boolean;
  readonly scene: string | null;
  readonly quitAfter?: number | null;
  readonly userArgs?: readonly string[];
  readonly engineArgs?: readonly string[];
  readonly silent?: boolean;
  readonly hiddenWindow?: { readonly projectCapsFrames: boolean };
}

/**
 * The flags for a window on the hidden desktop, which has no display for a vsynced present to wait
 * on (measured on 4.7.2 with NVIDIA: two frames a second, kept after vsync was turned off). The
 * splash presents before any script, so only the command line works.
 */
export function hiddenWindowFlags(engineArgs: readonly string[], projectCapsFrames: boolean): string[] {
  const capped = projectCapsFrames || engineArgs.includes('--max-fps');
  // The window station has no display, so the window is told to open on screen 0.
  const screen = engineArgs.includes('--screen') ? [] : ['--screen', '0'];
  return [...screen, '--disable-vsync', ...(capped ? [] : ['--max-fps', String(HIDDEN_WINDOW_FPS)])];
}

export const HIDDEN_WINDOW_FPS = 60;

/**
 * Whether what this server starts is to make no sound: yes unless [param requested] is `false`. A
 * windowed run's sound reaches the speakers of whoever is at the machine.
 */
export function resolveSilent(requested: unknown): boolean {
  return requested !== false;
}

/**
 * The engine's own flags a run may be given, each with the value it takes, if any. The command line
 * also takes flags that run a script, open another project or write files anywhere, so nothing is
 * passed through. The flags this server sets itself are taken as the arguments that set them.
 */
const ENGINE_FLAGS: Readonly<Record<string, 'none' | FlagValue>> = Object.freeze({
  '--verbose': 'none',
  '--quiet': 'none',
  '--debug-collisions': 'none',
  '--debug-paths': 'none',
  '--debug-navigation': 'none',
  '--debug-avoidance': 'none',
  '--debug-stringnames': 'none',
  '--debug-canvas-item-redraw': 'none',
  '--debug-mute-audio': 'none',
  '--print-fps': 'none',
  '--gpu-profile': 'none',
  '--gpu-validation': 'none',
  '--gpu-abort': 'none',
  '--disable-vsync': 'none',
  '--frame-delay': 'number',
  '--time-scale': 'number',
  '--fixed-fps': 'number',
  '--max-fps': 'number',
  '--windowed': 'none',
  '--resolution': 'size',
  '--write-movie': 'file',
  '--rendering-driver': 'driver',
  '--rendering-method': 'method',
  '--accessibility': 'accessibility',
});

type FlagValue = 'number' | 'size' | 'file' | 'driver' | 'method' | 'accessibility';

const VALUE_KIND: Readonly<Record<FlagValue, { pattern: RegExp; named: string }>> = {
  number: { pattern: /^\d+(?:\.\d+)?$/, named: 'a number' },
  size: { pattern: /^\d+x\d+$/, named: 'a size such as 1280x720' },
  file: { pattern: /^[^-]/, named: 'a file path' },
  // Named rather than any word, so only a driver the engine draws with gets in.
  driver: {
    pattern: /^(?:vulkan|d3d12|metal|opengl3|opengl3_es|opengl3_angle|dummy)$/,
    named: 'a rendering driver: vulkan, d3d12, metal, opengl3, opengl3_es, opengl3_angle or dummy',
  },
  method: {
    pattern: /^(?:forward_plus|mobile|gl_compatibility)$/,
    named: 'a rendering method: forward_plus, mobile or gl_compatibility',
  },
  accessibility: {
    pattern: /^(?:auto|always|disabled)$/,
    named: 'an accessibility mode: auto, always or disabled',
  },
};

/**
 * How a caller names its engine-flag option, so one list and one rule read in each caller's terms.
 */
export interface FlagSpelling {
  readonly option: string;
  readonly valueGoes: string;
  readonly example: string;
  readonly setBy: Readonly<Record<string, string>>;
}

export const ENGINE_ARGS_SPELLING: FlagSpelling = Object.freeze({
  option: 'engineArgs',
  valueGoes: 'the next entry',
  example: '["--max-fps", "60"]',
  setBy: Object.freeze({
    '--headless': "this tool's own argument, headless",
    '--audio-driver': "this tool's own argument, silent",
    '--quit-after': "this tool's own argument, frames, on editor_run check",
  }),
});

export const ENGINE_ARG_SPELLING: FlagSpelling = Object.freeze({
  option: '--engine-arg',
  valueGoes: 'the next --engine-arg',
  example: '--engine-arg --max-fps --engine-arg 60',
  setBy: Object.freeze({
    '--headless': 'gdharness test, which starts each engine headless unless its suites need a window',
    '--audio-driver': 'gdharness test, which starts every engine without sound',
    '--quit-after': 'gdharness test, which ends each engine when its suites are done',
  }),
});

export function engineFlags(
  given: readonly string[],
  spelling: FlagSpelling = ENGINE_ARGS_SPELLING,
): { ok: true } | { ok: false; reason: string } {
  for (let at = 0; at < given.length; at += 1) {
    const flag = given[at] ?? '';
    const takes = Object.hasOwn(ENGINE_FLAGS, flag) ? ENGINE_FLAGS[flag] : undefined;
    if (takes === undefined) {
      return { ok: false, reason: unknownFlagReason(flag, spelling) };
    }
    if (takes === 'none') {
      continue;
    }
    const value = given[at + 1];
    const kind = VALUE_KIND[takes];
    if (value === undefined || !kind.pattern.test(value)) {
      return {
        ok: false,
        reason: `${flag} takes ${kind.named} as ${spelling.valueGoes}, and ${value === undefined ? 'nothing followed it' : `${JSON.stringify(value)} is not one`}.`,
      };
    }
    at += 1;
  }
  return { ok: true };
}

function unknownFlagReason(flag: string, spelling: FlagSpelling): string {
  const setBy = Object.hasOwn(spelling.setBy, flag) ? spelling.setBy[flag] : undefined;
  if (setBy !== undefined) {
    return `${flag} is set by ${setBy}, rather than through ${spelling.option}.`;
  }
  const offered = Object.keys(ENGINE_FLAGS).join(', ');
  const writes =
    spelling === ENGINE_ARGS_SPELLING
      ? 'A value goes as the next entry'
      : 'Each flag and each value is one entry';
  return `${flag} is not one of the engine flags ${spelling.option} takes, which are those that change what the engine logs, draws for debugging, checks on the GPU, which renderer draws, how it times frames or whether it builds the tree a screen reader reads, and Movie Maker's --write-movie: ${offered}. ${writes}, as in ${spelling.example}.`;
}

export interface EngineFlagRules {
  readonly spelling: FlagSpelling;
  readonly judged: boolean;
  readonly movie: (given: readonly string[]) => string | null;
}

/**
 * Why [param given] cannot be handed to a run, or null. Every check is made here so no caller takes
 * a flag another refuses.
 */
export function engineFlagsRefusal(given: readonly string[], rules: EngineFlagRules): string | null {
  const checked = engineFlags(given, rules.spelling);
  if (!checked.ok) {
    return checked.reason;
  }
  if (rules.judged && given.includes('--quiet')) {
    return '--quiet stops the engine printing the lines this run is judged by, so it would read as an engine that printed nothing and no verdict could be given. Leave it out.';
  }
  return rules.movie(given);
}

/**
 * The entries of [param args] that are engine flags, which the engine does not read after `--`. A
 * game may read the same name itself, so this is said rather than refused.
 */
export function engineFlagsAmongGameArgs(args: readonly string[]): string[] {
  return args.filter(
    (one) => Object.hasOwn(ENGINE_FLAGS, one) || Object.hasOwn(ENGINE_ARGS_SPELLING.setBy, one),
  );
}

/**
 * The engine's argument list for running a project. Never `-d`: its stdin debugger loops a `debug>`
 * prompt with no stdin. The scene goes last as a res:// path, read positionally. Game arguments go
 * behind `--`, added here.
 */
export function runArguments(options: RunOptions): string[] {
  const args = [
    ...(options.headless ? ['--headless'] : []),
    ...(options.projectPath === null ? [] : ['--path', options.projectPath]),
  ];
  // The Dummy driver rather than a muted bus: streams still play and positions advance, and nothing
  // the game reads about its buses moves. A headless run has it already.
  if (options.silent === true && !options.headless) {
    args.push('--audio-driver', 'Dummy');
  }
  if (options.quitAfter !== undefined && options.quitAfter !== null) {
    args.push('--quit-after', String(options.quitAfter));
  }
  if (options.hiddenWindow !== undefined && !options.headless) {
    args.push(...hiddenWindowFlags(options.engineArgs ?? [], options.hiddenWindow.projectCapsFrames));
  }
  if (options.engineArgs !== undefined) {
    args.push(...options.engineArgs);
  }
  if (options.scene !== null) {
    args.push(`res://${options.scene}`);
  }
  if (options.userArgs !== undefined && options.userArgs.length > 0) {
    args.push('--', ...options.userArgs);
  }
  return args;
}

export interface EditorPorts {
  readonly lsp: number;
  readonly dap: number;
}

/**
 * The editor's argument list. Hidden is headless, and on Windows still on the hidden desktop. Only
 * [param draws] on Windows gives it a renderer there, which editor_capture needs. The
 * ports are named because editor settings are shared by every editor. The log file is the only way
 * to read editor output, kept off `user://logs/godot.log`, which the next process rotates.
 */
export function editorArguments(
  projectPath: string,
  ports: EditorPorts,
  logFile: string,
  hidden: boolean,
  silent: boolean,
  platform: NodeJS.Platform = process.platform,
  until: number | null = null,
  draws = false,
): string[] {
  const headless = hidden && !(draws && platform === 'win32');
  const windowed = hidden && !headless;
  // Godot passes over what follows `--`, so these mark the editor where a restart and the addon
  // read them.
  const marks = [
    ...(windowed ? [HIDDEN_EDITOR_MARK] : []),
    ...(until === null ? [] : [`${UNTIL_MARK}${String(until)}`]),
  ];
  return [
    '-e',
    ...(headless ? ['--headless'] : []),
    ...(windowed ? hiddenWindowFlags([], false) : []),
    // The editor's own sound. The games it plays are not given it, since the editor hands them no
    // audio driver.
    ...((silent || hidden) && !headless ? ['--audio-driver', 'Dummy'] : []),
    '--path',
    projectPath,
    '--lsp-port',
    String(ports.lsp),
    '--dap-port',
    String(ports.dap),
    '--log-file',
    logFile,
    ...(marks.length > 0 ? ['--', ...marks] : []),
  ];
}

/**
 * What a hidden editor with a window carries after `--`. Kept in step with `HIDDEN_MARK` in the
 * editor addon's bridge_client.gd.
 */
const HIDDEN_EDITOR_MARK = '--gdharness-hidden';

/**
 * What an editor that saves and quits once a process has gone carries after `--`, with that pid
 * after it. Kept in step with `UNTIL_MARK` in the editor addon's plugin.gd.
 */
const UNTIL_MARK = '--gdharness-until=';

/**
 * Whether an editor was started hidden and silent, read off the command line the operating system
 * reports. A restart is told nothing else about the editor it replaces.
 */
export function startedAs(commandLine: string): {
  hidden: boolean;
  silent: boolean;
  until: number | null;
  draws: boolean;
} {
  const words = commandLineWords(commandLine);
  const draws = words.includes(HIDDEN_EDITOR_MARK);
  const hidden = words.includes('--headless') || draws;
  const driver = words.indexOf('--audio-driver');
  const held = Number(words.find((word) => word.startsWith(UNTIL_MARK))?.slice(UNTIL_MARK.length));
  return {
    hidden,
    silent: hidden || (driver >= 0 && words[driver + 1] === 'Dummy'),
    until: Number.isInteger(held) && held > 0 ? held : null,
    draws,
  };
}

/**
 * [param line] split into words on white space outside double quotes. Only Windows reports one
 * string with quotes.
 */
export function commandLineWords(line: string): string[] {
  const words: string[] = [];
  let word = '';
  let inWord = false;
  let quoted = false;
  for (const character of line) {
    if (character === '"') {
      quoted = !quoted;
      inWord = true;
    } else if (!quoted && /\s/.test(character)) {
      if (inWord) {
        words.push(word);
      }
      word = '';
      inWord = false;
    } else {
      word += character;
      inWord = true;
    }
  }
  if (inWord) {
    words.push(word);
  }
  return words;
}

/**
 * What a server puts in the environment of an editor it opens, so the editor can say who opened it.
 * The addon reads only whether it is set. The other half is `OPENED_BY_A_SERVER` in
 * bridge_client.gd.
 */
export const OPENED_BY_A_SERVER = 'GDHARNESS_OPENED_BY_A_SERVER';

/**
 * What the editor addon sets to its own pid as it loads. Kept in step with `EDITOR_PID_VARIABLE` in
 * bridge_client.gd.
 */
export const EDITOR_PID_VARIABLE = 'GDHARNESS_EDITOR_PID';

/**
 * An environment whose `user://` is `home`, so a suite's saves stay out of the player's folder.
 * Windows reads `APPDATA`, Linux `XDG_DATA_HOME`. macOS reads neither and moving `HOME` moves far
 * more, so saves stay put there (measured on Godot 4.7.2, held by {@link savesStayPut}'s fixture).
 */
export function userDataIn(home: string, variables: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const moved = ['APPDATA', 'XDG_DATA_HOME'];
  const carried: NodeJS.ProcessEnv = {};
  for (const [name, value] of Object.entries(variables)) {
    // Windows compares variable names without case but a copied object does not, so `AppData` would
    // reach the child beside the one set below.
    if (!moved.some((named) => named.toLowerCase() === name.toLowerCase())) {
      carried[name] = value;
    }
  }
  for (const named of moved) {
    carried[named] = home;
  }
  return carried;
}

/**
 * Whether a run given {@link userDataIn}'s environment still writes its saves where the player's
 * are. One function serves the answer and the fixture that measures it, so they cannot disagree.
 */
export function savesStayPut(platform: NodeJS.Platform = process.platform): boolean {
  return platform === 'darwin';
}

/**
 * The prefix of this server's own variables, which a caller's environment may not set. They are the
 * contract with the addon, and a run given one would announce where nothing looks.
 */
export const RESERVED_VARIABLE_PREFIX = 'GDHARNESS_';

/**
 * The environment a run is given: the server's own, `user://` moved when asked, the caller's
 * variables over it, and the runtime directory last. Last because the caller can move it without
 * naming it: the addon derives the announcement directory from `TMP` and `TEMP`.
 */
export function environmentFor(
  options: { savesIn?: string; env?: Readonly<Record<string, string>>; runtimeDirectory: string },
  variables: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
): NodeJS.ProcessEnv {
  const environment =
    options.savesIn === undefined ? { ...variables } : userDataIn(options.savesIn, variables);
  const set = (name: string, value: string): void => {
    // Windows compares names without case while a copied object does not, so another case would
    // reach the child beside the one it replaces.
    if (platform === 'win32') {
      for (const spelt of Object.keys(environment)) {
        if (spelt !== name && spelt.toLowerCase() === name.toLowerCase()) {
          delete environment[spelt];
        }
      }
    }
    environment[name] = value;
  };
  for (const [name, value] of Object.entries(options.env ?? {})) {
    set(name, value);
  }
  set('GDHARNESS_RUNTIME_DIR', options.runtimeDirectory);
  return environment;
}

export const SAVES_NOT_MOVED_NOTE =
  'On macOS the engine reads user:// off HOME and ignores the variables that move it elsewhere, measured on Godot 4.7.2, so this run wrote its saves where the player keeps theirs. A suite that saves a game has written into the same folder as the copy being played, and one that tidies up after itself may have removed real saves.';
