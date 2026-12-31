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

export function envValue(name: string, variables: NodeJS.ProcessEnv = process.env): string | undefined {
  const value = variables[name];
  return value === undefined || value === '' ? undefined : value;
}

export function waitFromEnv(variable: string, fallback: number): number {
  const text = envValue(variable)?.trim() ?? '';
  const override = /^\d+$/.test(text) ? Number(text) : 0;
  return Number.isSafeInteger(override) && override > 0 ? override : fallback;
}

interface LaunchHost {
  readonly platform: NodeJS.Platform;
  readonly variables: NodeJS.ProcessEnv;
}

export function isHeadless(args: readonly string[]): boolean {
  const ours = args.indexOf('--');
  return (ours === -1 ? args : args.slice(0, ours)).includes('--headless');
}

export function resolveHeadless(requested: unknown, host: LaunchHost): boolean {
  if (typeof requested === 'boolean') {
    return requested;
  }
  if (host.platform === 'win32' || host.platform === 'darwin') {
    return false;
  }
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

export function hiddenWindowFlags(engineArgs: readonly string[], projectCapsFrames: boolean): string[] {
  const capped = projectCapsFrames || engineArgs.includes('--max-fps');
  // The window station has no display, so the window is told to open on screen 0.
  const screen = engineArgs.includes('--screen') ? [] : ['--screen', '0'];
  return [...screen, '--disable-vsync', ...(capped ? [] : ['--max-fps', String(HIDDEN_WINDOW_FPS)])];
}

export const HIDDEN_WINDOW_FPS = 60;

export function resolveSilent(requested: unknown): boolean {
  return requested !== false;
}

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

export function engineFlagsAmongGameArgs(args: readonly string[]): string[] {
  return args.filter(
    (one) => Object.hasOwn(ENGINE_FLAGS, one) || Object.hasOwn(ENGINE_ARGS_SPELLING.setBy, one),
  );
}

export function runArguments(options: RunOptions): string[] {
  const args = [
    ...(options.headless ? ['--headless'] : []),
    ...(options.projectPath === null ? [] : ['--path', options.projectPath]),
  ];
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
    args.push(...(options.scene.endsWith('.gd') ? ['--script'] : []), `res://${options.scene}`);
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

const HIDDEN_EDITOR_MARK = '--gdharness-hidden';

const UNTIL_MARK = '--gdharness-until=';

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

export const OPENED_BY_A_SERVER = 'GDHARNESS_OPENED_BY_A_SERVER';

export const EDITOR_PID_VARIABLE = 'GDHARNESS_EDITOR_PID';

const RUN_PROJECT_VARIABLE = 'GDHARNESS_RUN_PROJECT';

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

export function savesStayPut(platform: NodeJS.Platform = process.platform): boolean {
  return platform === 'darwin';
}

export const RESERVED_VARIABLE_PREFIX = 'GDHARNESS_';

export const RECORDING_VARIABLES: readonly string[] = [
  'GDHARNESS_RECORD',
  'GDHARNESS_REPLAY',
  'GDHARNESS_SEED',
];

export function environmentFor(
  options: {
    savesIn?: string;
    env?: Readonly<Record<string, string>>;
    runtimeDirectory: string;
    exportedFrom?: string;
  },
  variables: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
): NodeJS.ProcessEnv {
  const environment =
    options.savesIn === undefined ? { ...variables } : userDataIn(options.savesIn, variables);
  const set = (name: string, value: string): void => {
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
  if (options.exportedFrom !== undefined) {
    set(RUN_PROJECT_VARIABLE, options.exportedFrom);
  }
  return environment;
}

export const SAVES_NOT_MOVED_NOTE =
  'On macOS the engine reads user:// off HOME and ignores the variables that move it elsewhere, measured on Godot 4.7.2, so this run wrote its saves where the player keeps theirs. A suite that saves a game has written into the same folder as the copy being played, and one that tidies up after itself may have removed real saves.';
