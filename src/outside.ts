import process from 'node:process';
import { text } from 'node:stream/consumers';
import { fileURLToPath } from 'node:url';
import type { SeededFiles } from './pipeline-cache.js';
import { isRecord, isStringList } from './records.js';
import { type ChildProcess, spawnHidden } from './spawn.js';

interface OutsideSpec {
  readonly command: string;
  readonly args: readonly string[];
  readonly env?: Readonly<Record<string, string | undefined>>;
  readonly run?: {
    readonly transcript: string;
    readonly startedAt: number;
    readonly projectPath: string;
    readonly servedBy?: string;
    readonly serverPid?: number;
    readonly savesIn?: string;
    readonly seeded?: SeededFiles;
    readonly claim?: string;
    readonly profile?: string;
    readonly engineCalls?: boolean;
    readonly breakpoints?: readonly string[];
    readonly debugged?: boolean;
    readonly engineVersion?: string;
    readonly stopOnError?: boolean;
    readonly shippedRuntime?: string;
    readonly slot?: { readonly lock: string };
  };
  readonly desktop?: string;
  readonly output?: string;
  readonly exitNote?: string;
  readonly noActivate?: boolean;
}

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
  | 'seeded'
  | 'claim'
  | 'profile'
  | 'engineCalls'
  | 'breakpoints'
  | 'debugged'
  | 'engineVersion'
  | 'stopOnError'
  | 'shippedRuntime'
>;

function isStamps(value: unknown): value is SeededFiles {
  return (
    isRecord(value) &&
    Object.values(value).every(
      (stamp) => Array.isArray(stamp) && stamp.length === 2 && stamp.every((one) => typeof one === 'number'),
    )
  );
}

function optionalRunFieldsAreTyped(
  value: Readonly<Record<string, unknown>>,
): value is Readonly<Record<string, unknown>> & OptionalRunFields {
  const {
    servedBy,
    serverPid,
    savesIn,
    seeded,
    claim,
    profile,
    engineCalls,
    breakpoints,
    debugged,
    engineVersion,
    stopOnError,
    shippedRuntime,
  } = value;
  return (
    (shippedRuntime === undefined || typeof shippedRuntime === 'string') &&
    (servedBy === undefined || typeof servedBy === 'string') &&
    (serverPid === undefined || typeof serverPid === 'number') &&
    (savesIn === undefined || typeof savesIn === 'string') &&
    (seeded === undefined || isStamps(seeded)) &&
    (claim === undefined || typeof claim === 'string') &&
    (profile === undefined || typeof profile === 'string') &&
    (engineCalls === undefined || typeof engineCalls === 'boolean') &&
    (breakpoints === undefined || isStringList(breakpoints)) &&
    (debugged === undefined || typeof debugged === 'boolean') &&
    (engineVersion === undefined || typeof engineVersion === 'string') &&
    (stopOnError === undefined || typeof stopOnError === 'boolean')
  );
}

function optionalRunFieldsOf(value: Readonly<Record<string, unknown>>): OptionalRunFields | null {
  if (!optionalRunFieldsAreTyped(value)) {
    return null;
  }
  const {
    servedBy,
    serverPid,
    savesIn,
    seeded,
    claim,
    profile,
    engineCalls,
    breakpoints,
    debugged,
    engineVersion,
    stopOnError,
    shippedRuntime,
  } = value;
  return {
    ...(servedBy === undefined ? {} : { servedBy }),
    ...(serverPid === undefined ? {} : { serverPid }),
    ...(savesIn === undefined ? {} : { savesIn }),
    ...(seeded === undefined ? {} : { seeded }),
    ...(claim === undefined ? {} : { claim }),
    ...(profile === undefined ? {} : { profile }),
    ...(engineCalls === undefined ? {} : { engineCalls }),
    ...(breakpoints === undefined ? {} : { breakpoints }),
    ...(debugged === undefined ? {} : { debugged }),
    ...(engineVersion === undefined ? {} : { engineVersion }),
    ...(stopOnError === undefined ? {} : { stopOnError }),
    ...(shippedRuntime === undefined ? {} : { shippedRuntime }),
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
