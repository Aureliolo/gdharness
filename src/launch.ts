/**
 * How the game is started: the decision to open a window and the argument list the engine
 * receives. Both are pure so that they can be asserted directly, because the argv of a spawned
 * process is not visible from any tool's response.
 */

import { EngineUsageError } from './errors.js';

/** [param value] as a whole number above 0, null when [param flag] was not given. */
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
 * An environment variable's value, with the empty string read as unset.
 *
 * A variable exported with nothing in it is how a shell says "not configured", and reading it
 * as a configured empty value picks a tool profile of "" or a page size that will not parse.
 */
export function envValue(name: string, variables: NodeJS.ProcessEnv = process.env): string | undefined {
  const value = variables[name];
  return value === undefined || value === '' ? undefined : value;
}

/**
 * [param variable] as a positive whole number of milliseconds, or [param fallback] when it is not
 * one. Whole digits only, since `parseInt` reads `1e5` as 1 and `90s` as 90, a wait that gives up
 * at once.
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
 * Whether to launch the game without a window.
 *
 * A headless Godot renders nothing, so capture_screenshot, capture_viewport and the input
 * injection tools cannot work against a game started that way: they fail in the dummy texture
 * storage, and run_project is the only way to start a game over MCP.
 *
 * Left to itself this follows the environment. CI is both the place that needs headless and
 * the place with no display, so deciding on the display keeps every existing headless run
 * headless while letting the visual tools work on a desktop with no configuration. An explicit
 * true or false overrides it. Windows and macOS always have a display.
 */
export function resolveHeadless(requested: unknown, host: LaunchHost): boolean {
  if (typeof requested === 'boolean') {
    return requested;
  }
  if (host.platform === 'win32' || host.platform === 'darwin') {
    return false;
  }
  // Through envValue because a display variable exported empty means no display, the same as
  // one that was never exported: a bare `??` here would read `DISPLAY=""` as a desktop.
  return (
    envValue('DISPLAY', host.variables) === undefined &&
    envValue('WAYLAND_DISPLAY', host.variables) === undefined
  );
}

export interface RunOptions {
  /** The project to run, or null for an exported build, which carries its own pack. */
  readonly projectPath: string | null;
  readonly headless: boolean;
  /** The scene as the project names it, `scenes/main.tscn`, or null for the main scene. */
  readonly scene: string | null;
  /** Frames to run before the engine quits on its own, or null to run until stopped. */
  readonly quitAfter?: number | null;
  /** What the game itself is to read, which is everything after `--` on the command line. */
  readonly userArgs?: readonly string[];
  /** Engine flags, checked by [method engineFlags], which go before the `--`. */
  readonly engineArgs?: readonly string[];
  /** Whether the run makes no sound. A headless one makes none whatever this says. */
  readonly silent?: boolean;
  /** Set for a window on the hidden desktop: whether the project caps its own frames. */
  readonly hiddenWindow?: { readonly projectCapsFrames: boolean };
}

/**
 * The engine flags a window on the hidden desktop starts with, given the [param engineArgs] the
 * caller passed and whether the project caps its own frames.
 *
 * The hidden desktop belongs to a window station with no display, so a present that waits for the
 * refresh has none to wait for. Measured with NVIDIA's driver on 4.7.2: a Vulkan game with vsync on
 * presented every 500 ms, two frames a second, and a window that had presented one such frame kept
 * that pace after vsync was turned off as it ran. The boot splash presents before any script runs,
 * so only the command line can turn it off in time. The cap stands in for the refresh a display
 * would hold the game to. A cap does not wait on one.
 */
export function hiddenWindowFlags(engineArgs: readonly string[], projectCapsFrames: boolean): string[] {
  const capped = projectCapsFrames || engineArgs.includes('--max-fps');
  // The window station has no display, so a window is told to open on screen 0, one that exists.
  const screen = engineArgs.includes('--screen') ? [] : ['--screen', '0'];
  return [...screen, '--disable-vsync', ...(capped ? [] : ['--max-fps', String(HIDDEN_WINDOW_FPS)])];
}

/** The frames a second a window on the hidden desktop is held to when nothing else caps it. */
export const HIDDEN_WINDOW_FPS = 60;

/**
 * Whether what this server starts is to make no sound: yes unless [param requested] is `false`.
 *
 * A windowed run is kept off the desktop somebody is using, and its sound was not: it came out of
 * the machine's speakers at whatever hour a session ran it, the same intrusion by the other sense,
 * and a session that ran a game's tests played its music on the owner's machine. Sound is for the
 * call that asks for it.
 */
export function resolveSilent(requested: unknown): boolean {
  return requested !== false;
}

/**
 * The engine's own flags a run may be given, each with the value it takes after it, if any.
 *
 * Only flags that change what the engine logs, draws for debugging, checks on the GPU, which renderer
 * draws, how it times frames, the window mode a run starts in (`--windowed`, which lets `--resolution`
 * size a project whose mode is full screen) or whether it builds the tree a screen reader reads, and Movie Maker's
 * `--write-movie`, whose file the server holds to the rules a written capture is held to before the
 * run starts (`movieRefusal`). The command line also takes flags that run a script, open another
 * project, export or write files anywhere, and a tool that passed anything through would hand a
 * caller all of those. The flags this server sets itself (--headless, --path, --audio-driver,
 * --quit-after) are taken as the arguments that set them.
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

/** The kinds of value a flag can take after it. */
type FlagValue = 'number' | 'size' | 'file' | 'driver' | 'method' | 'accessibility';

/** The value each kind of flag takes, as the refusal for a wrong one names it. */
const VALUE_KIND: Readonly<Record<FlagValue, { pattern: RegExp; named: string }>> = {
  number: { pattern: /^\d+(?:\.\d+)?$/, named: 'a number' },
  size: { pattern: /^\d+x\d+$/, named: 'a size such as 1280x720' },
  file: { pattern: /^[^-]/, named: 'a file path' },
  // Named rather than any word, so the value is one the engine draws with and nothing else rides in.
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
 * How a caller names the way it takes engine flags, so one list and one rule read in each caller's
 * own terms: the option, where a flag's value goes, an example, and who sets each flag it keeps.
 */
export interface FlagSpelling {
  /** What the caller calls the option that takes the flags. */
  readonly option: string;
  /** Where a flag's value goes, as the refusal for a missing one names it. */
  readonly valueGoes: string;
  /** A flag with its value, written as the caller writes it. */
  readonly example: string;
  /** Who sets each flag the caller keeps for itself, as the refusal for passing one names it. */
  readonly setBy: Readonly<Record<string, string>>;
}

/** The spelling of project_test's and editor_run's `engineArgs`. */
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

/** The spelling of `gdharness test`'s `--engine-arg`, which takes one entry each time. */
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

/** [param given] as the engine flags a run is handed, or why it cannot be. */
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

/** Why [param flag] is not taken: the caller sets it itself, or it is not an engine flag it passes. */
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

/** What a caller's run is judged by, beside the flags it takes. */
export interface EngineFlagRules {
  readonly spelling: FlagSpelling;
  /** Whether the run's verdict is read from the lines the engine prints. */
  readonly judged: boolean;
  /** Why the run cannot write the movie the flags ask for, or null: it depends on where it runs. */
  readonly movie: (given: readonly string[]) => string | null;
}

/**
 * Why [param given] cannot be handed to a run, or null. Every check on engine flags is made here,
 * so a caller cannot take a flag another refuses.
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
 * The entries of a game's own [param args] that are engine flags, which the engine does not read
 * after the `--` they go behind. A game may read a flag of the same name itself, so this is said
 * rather than refused.
 */
export function engineFlagsAmongGameArgs(args: readonly string[]): string[] {
  return args.filter(
    (one) => Object.hasOwn(ENGINE_FLAGS, one) || Object.hasOwn(ENGINE_ARGS_SPELLING.setBy, one),
  );
}

/**
 * The engine's argument list for running a project.
 *
 * Never `-d`: it turns on the engine's own stdin debugger, which breaks into a `debug>` prompt
 * on the first script error and, on a process with no stdin, prints that prompt in a loop
 * forever instead of the error. Without it the error is printed and the game carries on, which
 * is what the log reads. The scene goes last as a res:// path rather than the text that arrived,
 * because the engine reads that argument positionally and a value beginning with a dash would be
 * another option to it.
 *
 * The game's own arguments go last, behind the `--` the engine splits on: everything after it is
 * what `OS.get_cmdline_user_args()` answers, and everything before it the engine reads as its
 * own. A caller passing `--screen=shop` means the game's flag, so the separator is added here
 * rather than left to be remembered.
 */
export function runArguments(options: RunOptions): string[] {
  const args = [
    ...(options.headless ? ['--headless'] : []),
    ...(options.projectPath === null ? [] : ['--path', options.projectPath]),
  ];
  // The Dummy driver rather than a muted bus: every stream plays and every position advances, so
  // what the game is playing can still be asked, and nothing the game reads about its buses moves.
  // A headless run has it already.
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

/** Where an editor is told to serve its language server and its debug adapter. */
export interface EditorPorts {
  readonly lsp: number;
  readonly dap: number;
}

/**
 * The engine's argument list for opening the editor on a project.
 *
 * Visible unless [param hidden]: the editor is the user's, and the owner wants one ordinary editor
 * on the desktop in use. Hidden on Windows is a window on the hidden desktop, which draws, so its
 * 2D and 3D views can be captured, and shows nowhere. Hidden on any other [param platform] is
 * headless. A hidden editor serves the bridge, the language server, the debug adapter and the
 * games it plays as a visible one does. Pure for the same reason
 * as the rest of this file, since the editor is spawned detached and its argv appears in no tool's
 * answer.
 *
 * The two ports are named rather than left to the editor settings, which are one file for every
 * editor on the machine: without this the second editor to open binds neither, and every script
 * and debug tool behind it is answered by the first one about a different project.
 *
 * The log file is the only way anything here can read what the editor prints. An editor's console
 * reaches no plugin, so the addon cannot scrape it, and an editor in self-contained mode writes no
 * log of its own. Asking for one at the start is what makes `editor_output op: "editor"` possible
 * at all, and only for an editor this server opened. Away from the project's own
 * `user://logs/godot.log` for the reason every other engine start here is: that file is rotated by
 * whichever process starts next, and a game would rotate it out from under the editor.
 */
export function editorArguments(
  projectPath: string,
  ports: EditorPorts,
  logFile: string,
  hidden: boolean,
  silent: boolean,
  platform: NodeJS.Platform = process.platform,
  until: number | null = null,
): string[] {
  const headless = hidden && platform !== 'win32';
  const windowed = hidden && !headless;
  // Godot passes over what follows `--`, so these mark the editor where a restart and the addon read them.
  const marks = [
    ...(windowed ? [HIDDEN_EDITOR_MARK] : []),
    ...(until === null ? [] : [`${UNTIL_MARK}${String(until)}`]),
  ];
  return [
    '-e',
    ...(headless ? ['--headless'] : []),
    ...(windowed ? hiddenWindowFlags([], false) : []),
    // The editor's own sound: a tool script, a preview, a scene playing in the viewport. A
    // headless editor has none already, and a hidden one is never heard. The games it plays are
    // not given it, since the editor hands them no audio driver of its own.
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
 * What a hidden editor with a window carries on its command line, after `--`. Kept in step with
 * `HIDDEN_MARK` in the editor addon's bridge_client.gd.
 */
const HIDDEN_EDITOR_MARK = '--gdharness-hidden';

/**
 * What an editor that saves and quits once a process has gone carries after `--`, with that pid
 * after it. Kept in step with `UNTIL_MARK` in the editor addon's plugin.gd.
 */
const UNTIL_MARK = '--gdharness-until=';

/**
 * Whether an editor was started hidden and silent, read off the command line the operating system
 * reports for its process.
 *
 * A restart is told nothing else about the editor it replaces: a server that did not open it never
 * saw its arguments, and the greeting carries none. Read as words, so a flag is matched whole and
 * `--audio-driver` with the word after it. A hidden editor is silent whatever it was given, which is
 * what one brought back visible keeps.
 */
export function startedAs(commandLine: string): { hidden: boolean; silent: boolean; until: number | null } {
  const words = commandLineWords(commandLine);
  const hidden = words.includes('--headless') || words.includes(HIDDEN_EDITOR_MARK);
  const driver = words.indexOf('--audio-driver');
  const held = Number(words.find((word) => word.startsWith(UNTIL_MARK))?.slice(UNTIL_MARK.length));
  return {
    hidden,
    silent: hidden || (driver >= 0 && words[driver + 1] === 'Dummy'),
    until: Number.isInteger(held) && held > 0 ? held : null,
  };
}

/**
 * [param line] split into its words: on white space outside double quotes, with the quotes taken
 * out. Windows reports a command line as the one string it was started with. The other platforms'
 * readings arrive as words joined by spaces and have no quotes to take out.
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
 * What a server puts in the environment of an editor it opens, so that the editor can say who
 * opened it and the answer decides who may open it again.
 *
 * Set to anything rather than to a particular word: the addon reads whether it is there. The other
 * half of the pair is `OPENED_BY_A_SERVER` in bridge_client.gd.
 */
export const OPENED_BY_A_SERVER = 'GDHARNESS_OPENED_BY_A_SERVER';

/**
 * What the editor addon sets to its own pid as it loads, so the games it plays can say which editor
 * played them and an editor started by another editor can tell. Kept in step with
 * `EDITOR_PID_VARIABLE` in bridge_client.gd.
 */
export const EDITOR_PID_VARIABLE = 'GDHARNESS_EDITOR_PID';

/**
 * An environment whose `user://` is `home`, so an engine writes its saves nowhere anybody keeps
 * theirs.
 *
 * A test tier is the case that matters. Godot resolves `user://` from the environment, so a suite
 * that saves a game writes into the same folder as the copy of that game somebody plays: run the
 * tier while a game is open and the tier's own files land in the player's save list, and a suite
 * that tidies up after itself rewrites every real save on the way out. Found by using this tool on
 * a project whose own gate had guarded against it for months, which is the sort of thing a harness
 * should not leave to each project to discover.
 *
 * Windows reads `APPDATA` and Linux `XDG_DATA_HOME`. macOS reads neither: its user directory hangs
 * off `HOME`, and moving that moves far more than saves, so a run there still writes where it
 * always did. That last sentence is measured, not remembered: a probe printing
 * `OS.get_user_data_dir()` under this environment on Godot 4.7.2 answered
 * `~/Library/Application Support/Godot/app_userdata/...` on macOS and the moved directory on the
 * other two, and the fixture that took the reading holds it against {@link savesStayPut}.
 */
export function userDataIn(home: string, variables: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const moved = ['APPDATA', 'XDG_DATA_HOME'];
  const carried: NodeJS.ProcessEnv = {};
  for (const [name, value] of Object.entries(variables)) {
    // Windows compares variable names without case but a copied object does not, so a machine
    // spelling it AppData would hand the child both that and the one set below, and which of
    // them the engine reads is nobody's decision.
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
 * Whether a run given {@link userDataIn}'s environment still writes its saves where the player's are.
 *
 * One function for the answer and the fixture that measures it, so the note a caller reads and the
 * expectation the engine tier holds cannot say different things: an engine that starts honouring
 * the variable on macOS fails the fixture there, and the change that makes it pass is the change
 * that stops saying this.
 */
export function savesStayPut(platform: NodeJS.Platform = process.platform): boolean {
  return platform === 'darwin';
}

/**
 * The prefix this server's own variables carry, which a caller's environment may not set.
 *
 * They are the contract between this server and the addon in the game: which directory the game
 * announces itself in, and which editor played it. A run given one of its own would announce
 * where nothing looks, so the start that asked for it would answer that no runtime came up about
 * a game that is running and talking to somebody else's directory.
 */
export const RESERVED_VARIABLE_PREFIX = 'GDHARNESS_';

/**
 * The environment a run is given: the server's own, with `user://` moved when the caller named a
 * directory for it and their variables over the top, and the runtime directory last.
 *
 * Last because it is the one variable whose value decides whether this server can find the game
 * at all, and the caller's own variables can move it without naming it: `OS.get_temp_dir()` reads
 * `TMP` and `TEMP` on Windows, and the addon derives the announcement directory from that where
 * `XDG_RUNTIME_DIR` is unset. So a run that moves the temporary directory, which is an ordinary
 * thing to want, would otherwise announce somewhere this server never looks.
 */
export function environmentFor(
  options: { savesIn?: string; env?: Readonly<Record<string, string>>; runtimeDirectory: string },
  variables: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
): NodeJS.ProcessEnv {
  const environment =
    options.savesIn === undefined ? { ...variables } : userDataIn(options.savesIn, variables);
  const set = (name: string, value: string): void => {
    // Windows compares names without case while a copied object does not, so a variable named in
    // another case would reach the child beside the one it was meant to replace.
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

/** What a run is told when its saves could not be moved, which is the half nothing said. */
export const SAVES_NOT_MOVED_NOTE =
  'On macOS the engine reads user:// off HOME and ignores the variables that move it elsewhere, measured on Godot 4.7.2, so this run wrote its saves where the player keeps theirs. A suite that saves a game has written into the same folder as the copy being played, and one that tidies up after itself may have removed real saves.';
