/**
 * Starting a process outside the server's process tree. The harness kills the server's tree by
 * walking parent pids, and a `detached` child still has the server as parent (measured on Windows
 * with `taskkill /T`). So the server starts `keeper.js`, which starts the target (for a run, a
 * keeper holding the game) and exits once it has the pid.
 */

import process from 'node:process';
import { text } from 'node:stream/consumers';
import { fileURLToPath } from 'node:url';
import { isRecord, isStringList } from './records.js';
import { type ChildProcess, spawnHidden } from './spawn.js';

interface OutsideSpec {
  readonly command: string;
  readonly args: readonly string[];
  /** The environment it starts with. Absent is the launcher's own, which is the server's. */
  readonly env?: Readonly<Record<string, string | undefined>>;
  readonly run?: {
    readonly transcript: string;
    readonly startedAt: number;
    readonly projectPath: string;
    readonly servedBy?: string;
    readonly serverPid?: number;
    readonly savesIn?: string;
    /**
     * Where the keeper writes the run's script profile. The keeper is the game's debugger then,
     * since it outlives the server.
     */
    readonly profile?: string;
    /** Whether the keeper times native calls. Meaningful only with [member profile]. */
    readonly engineCalls?: boolean;
    /**
     * The breakpoints the game starts with, as `res://path:line`. The keeper is its debugger, as
     * for a profile.
     */
    readonly breakpoints?: readonly string[];
    /**
     * False for a game that must not be given the debugger's flags: a release export refuses
     * `--remote-debug` and quits.
     */
    readonly debugged?: boolean;
    /** The engine's version, which the keeper's debugger reads to know what the engine can evaluate. */
    readonly engineVersion?: string;
    /**
     * The engine slot the server took for the run. The keeper takes it over once the game has
     * started and gives it back when the run ends.
     */
    readonly slot?: { readonly lock: string };
  };
  /** A Windows desktop to start it on, where its windows neither show nor take the focus. */
  readonly desktop?: string;
  /** A file the desktop helper's output is appended to where there is no run. */
  readonly output?: string;
  /**
   * A file the keeper writes the process's exit status into, as a whole number, where there is no
   * run.
   */
  readonly exitNote?: string;
  /** Windows: show its first window without activating it, so it takes nobody's keyboard. */
  readonly noActivate?: boolean;
}

/**
 * What crosses to the launcher and keeper: the spec with its environment as changes from the
 * server's own (null removes a variable), since the whole environment holds API keys. Sent over
 * stdin, because a command line is readable machine-wide and the keeper lives as long as the run.
 */
export interface SentSpec {
  readonly command: string;
  readonly args: readonly string[];
  readonly envChanges: Readonly<Record<string, string | null>>;
  readonly run?: OutsideSpec['run'];
  readonly desktop?: string;
  readonly output?: string;
  readonly exitNote?: string;
  readonly noActivate?: boolean;
}

function changesFrom(env: OutsideSpec['env'], base: NodeJS.ProcessEnv): Record<string, string | null> {
  const changes: Record<string, string | null> = {};
  if (env === undefined) {
    return changes;
  }
  for (const [name, value] of Object.entries(env)) {
    if (value !== undefined && base[name] !== value) {
      changes[name] = value;
    }
  }
  for (const name of Object.keys(base)) {
    if (env[name] === undefined) {
      changes[name] = null;
    }
  }
  return changes;
}

export function withChanges(
  base: NodeJS.ProcessEnv,
  changes: Readonly<Record<string, string | null>>,
): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...base };
  for (const [name, value] of Object.entries(changes)) {
    if (value === null) {
      delete env[name];
    } else {
      env[name] = value;
    }
  }
  return env;
}

export function sendSpec(child: Pick<ChildProcess, 'stdin'>, spec: SentSpec): void {
  child.stdin?.end(JSON.stringify(spec), 'utf8');
}

export async function receivedSpec(): Promise<SentSpec> {
  const received = await text(process.stdin);
  const spec = sentSpecOf(JSON.parse(received));
  if (spec === null) {
    throw new Error(`What came down stdin is not a spec a server sends: ${received.slice(0, 200)}`);
  }
  return spec;
}

function envChangesOf(value: unknown): Record<string, string | null> | null {
  if (!isRecord(value)) {
    return null;
  }
  const changes: Record<string, string | null> = {};
  for (const [name, change] of Object.entries(value)) {
    if (typeof change !== 'string' && change !== null) {
      return null;
    }
    changes[name] = change;
  }
  return changes;
}

function runOf(value: unknown): NonNullable<OutsideSpec['run']> | null {
  if (!isRecord(value)) {
    return null;
  }
  const { transcript, startedAt, projectPath, slot } = value;
  const held = slot === undefined ? undefined : slotOf(slot);
  const optional = optionalRunFieldsOf(value);
  if (
    typeof transcript !== 'string' ||
    typeof startedAt !== 'number' ||
    typeof projectPath !== 'string' ||
    optional === null ||
    held === null
  ) {
    return null;
  }
  return {
    transcript,
    startedAt,
    projectPath,
    ...optional,
    ...(held === undefined ? {} : { slot: held }),
  };
}

type OptionalRunFields = Pick<
  NonNullable<OutsideSpec['run']>,
  | 'servedBy'
  | 'serverPid'
  | 'savesIn'
  | 'profile'
  | 'engineCalls'
  | 'breakpoints'
  | 'debugged'
  | 'engineVersion'
>;

function optionalRunFieldsAreTyped(
  value: Readonly<Record<string, unknown>>,
): value is Readonly<Record<string, unknown>> & OptionalRunFields {
  const { servedBy, serverPid, savesIn, profile, engineCalls, breakpoints, debugged, engineVersion } = value;
  return (
    (servedBy === undefined || typeof servedBy === 'string') &&
    (serverPid === undefined || typeof serverPid === 'number') &&
    (savesIn === undefined || typeof savesIn === 'string') &&
    (profile === undefined || typeof profile === 'string') &&
    (engineCalls === undefined || typeof engineCalls === 'boolean') &&
    (breakpoints === undefined || isStringList(breakpoints)) &&
    (debugged === undefined || typeof debugged === 'boolean') &&
    (engineVersion === undefined || typeof engineVersion === 'string')
  );
}

function optionalRunFieldsOf(value: Readonly<Record<string, unknown>>): OptionalRunFields | null {
  if (!optionalRunFieldsAreTyped(value)) {
    return null;
  }
  const { servedBy, serverPid, savesIn, profile, engineCalls, breakpoints, debugged, engineVersion } = value;
  return {
    ...(servedBy === undefined ? {} : { servedBy }),
    ...(serverPid === undefined ? {} : { serverPid }),
    ...(savesIn === undefined ? {} : { savesIn }),
    ...(profile === undefined ? {} : { profile }),
    ...(engineCalls === undefined ? {} : { engineCalls }),
    ...(breakpoints === undefined ? {} : { breakpoints }),
    ...(debugged === undefined ? {} : { debugged }),
    ...(engineVersion === undefined ? {} : { engineVersion }),
  };
}

function slotOf(value: unknown): { readonly lock: string } | null {
  const { lock }: Record<string, unknown> = isRecord(value) ? value : {};
  return typeof lock === 'string' ? { lock } : null;
}

function sentSpecOf(value: unknown): SentSpec | null {
  if (!isRecord(value)) {
    return null;
  }
  const { command, args, envChanges, run, desktop, noActivate, output, exitNote } = value;
  const changes = envChangesOf(envChanges);
  const ran = run === undefined ? undefined : runOf(run);
  if (
    typeof command !== 'string' ||
    !isStringList(args) ||
    changes === null ||
    ran === null ||
    (desktop !== undefined && typeof desktop !== 'string') ||
    (output !== undefined && typeof output !== 'string') ||
    (exitNote !== undefined && typeof exitNote !== 'string') ||
    (noActivate !== undefined && typeof noActivate !== 'boolean')
  ) {
    return null;
  }
  return {
    command,
    args,
    envChanges: changes,
    ...(ran === undefined ? {} : { run: ran }),
    ...(desktop === undefined ? {} : { desktop }),
    ...(output === undefined ? {} : { output }),
    ...(exitNote === undefined ? {} : { exitNote }),
    ...(noActivate === undefined ? {} : { noActivate }),
  };
}

type Launched = { readonly pid: number; readonly keeperPid?: number } | { readonly error: string };

export const KEEPER_SCRIPT = fileURLToPath(new URL('keeper.js', import.meta.url));

/** The one line a launcher or keeper hands back: `pid N`, `pid N keeper M`, or `error` and why. */
export function readLaunched(printed: string): Launched {
  const line =
    printed
      .split('\n')
      .find((one) => one.trim() !== '')
      ?.trim() ?? '';
  const pid = /^pid (\d+)(?: keeper (\d+))?$/.exec(line);
  if (pid?.[1] !== undefined) {
    return { pid: Number(pid[1]), ...(pid[2] === undefined ? {} : { keeperPid: Number(pid[2]) }) };
  }
  return { error: line.replace(/^error /, '') || 'the launcher said nothing' };
}

/**
 * Starts [param spec] outside the calling process's tree, and answers once it is running. [param
 * runtime] runs the keeper too, and [param keeper] is the script for a caller that is not the
 * bundle.
 */
export async function launchOutsideTheTree(
  spec: OutsideSpec,
  runtime = process.execPath,
  keeper = KEEPER_SCRIPT,
): Promise<Launched> {
  return await new Promise<Launched>((resolve) => {
    const launcher = spawnHidden(runtime, [keeper, 'launch'], {
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    sendSpec(launcher, {
      command: spec.command,
      args: spec.args,
      envChanges: changesFrom(spec.env, process.env),
      ...(spec.run === undefined ? {} : { run: spec.run }),
      ...(spec.desktop === undefined ? {} : { desktop: spec.desktop }),
      ...(spec.output === undefined ? {} : { output: spec.output }),
      ...(spec.exitNote === undefined ? {} : { exitNote: spec.exitNote }),
      ...(spec.noActivate === true ? { noActivate: true } : {}),
    });
    let printed = '';
    let complained = '';
    launcher.stdout.on('data', (chunk: Buffer) => {
      printed += chunk.toString();
    });
    launcher.stderr.on('data', (chunk: Buffer) => {
      complained += chunk.toString();
    });
    launcher.once('error', (error: Error) => {
      resolve({ error: `the launcher did not start: ${error.message}` });
    });
    launcher.once('close', () => {
      const launched = readLaunched(printed);
      resolve(
        'error' in launched && complained.trim() !== ''
          ? { error: `${launched.error}: ${complained.trim()}` }
          : launched,
      );
    });
  });
}
