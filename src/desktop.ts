import { rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { CompiledHelper, HELPER_COMPILE_MS } from './compiled-helper.js';
import { HelpedChild, helperFor, type StreamKind } from './desktop-process.js';
import { HELPER_SOURCE } from './desktop-source.js';
import { type HelperFiles, helperPid } from './helper-files.js';
import type { ChildProcess, SpawnOptions } from './spawn.js';
import { mendBeforeStart } from './uid-cache.js';

export function engineJobName(pid: number): string {
  return `gdharness-engine-${String(pid)}`;
}

export const HIDDEN_DESKTOP = 'gdharness';

export function windowedDesktop(lane: number): string {
  return lane === 0 ? HIDDEN_DESKTOP : `${HIDDEN_DESKTOP}-${String(lane)}`;
}

const DESKTOP_VARIABLE = 'GDHARNESS_DESKTOP';

const HELPER = new CompiledHelper('desktop helper', 'gdharness-desktop', HELPER_SOURCE, {
  program: true,
  cached: true,
});

export function helperAssembly(directory = tmpdir()): string {
  return HELPER.assembly(directory);
}

export function ensureHelperCompiled(
  directory = tmpdir(),
  budgetMs = HELPER_COMPILE_MS,
  wait = true,
): Promise<string | null> {
  return HELPER.ensure(directory, budgetMs, wait);
}

/** The Microsoft C runtime's quoting: every quote escaped, and every run of backslashes before a quote doubled. */
function quoted(argument: string): string {
  if (argument !== '' && !/[\s"]/.test(argument)) {
    return argument;
  }
  let text = '"';
  let backslashes = 0;
  for (const character of argument) {
    if (character === '\\') {
      backslashes += 1;
      continue;
    }
    text +=
      character === '"' ? `${'\\'.repeat(backslashes * 2 + 1)}"` : `${'\\'.repeat(backslashes)}${character}`;
    backslashes = 0;
  }
  return `${text}${'\\'.repeat(backslashes * 2)}"`;
}

export function windowsCommandLine(command: string, args: readonly string[]): string {
  return [command, ...args].map(quoted).join(' ');
}

export function throughHelper(
  how: {
    readonly desktop?: string;
    readonly noActivate?: boolean;
    readonly directory: string;
    readonly affinity?: bigint;
    readonly endsWithHelper?: boolean;
    readonly separateErrors?: boolean;
    readonly lane?: { readonly file: string; readonly number: number };
    readonly streams?: readonly [string, string, string];
    readonly environment?: string;
  },
  command: string,
  args: readonly string[],
  files: HelperFiles,
  assembly = helperAssembly(),
): { command: string; args: string[] } {
  mendBeforeStart(args, how.directory);
  const fields = [
    how.desktop ?? '',
    windowsCommandLine(command, args),
    files.pid,
    how.noActivate === true ? '1' : '0',
    files.stop,
    how.directory,
    files.step,
    how.affinity === undefined ? '' : how.affinity.toString(),
    files.exit,
    how.endsWithHelper === true ? '1' : '0',
    how.separateErrors === true ? '1' : '0',
    how.lane?.file ?? '',
    how.lane === undefined ? '' : String(how.lane.number),
    ...(how.streams ?? ['', '', '']),
    how.environment ?? '',
  ];
  writeFileSync(
    files.spec,
    fields.map((field) => Buffer.from(field, 'utf8').toString('base64')).join('\n'),
    'utf8',
  );
  return { command: assembly, args: [files.spec, files.error, files.step] };
}

export interface DesktopStart {
  readonly child: ChildProcess;
  readonly files: HelperFiles;
  stop(): void;
  pid(): number | undefined;
}

export function spawnOnDesktop(
  how: {
    readonly desktop?: string;
    readonly noActivate?: boolean;
    readonly directory: string;
    readonly affinity?: bigint;
    readonly endsWithHelper?: boolean;
    readonly separateErrors?: boolean;
    readonly lane?: { readonly file: string; readonly number: number };
    readonly scratch: string;
    readonly stop?: string;
    readonly exit?: string;
    readonly outputFile?: string | undefined;
  },
  command: string,
  args: readonly string[],
  options: SpawnOptions,
  assembly = helperAssembly(),
): DesktopStart {
  const files: HelperFiles = {
    spec: join(how.scratch, 'spec'),
    pid: join(how.scratch, 'pid'),
    error: join(how.scratch, 'error'),
    stop: how.stop ?? '',
    step: join(how.scratch, 'step'),
    exit: how.exit ?? '',
  };
  for (const file of [files.pid, files.error, files.step, files.stop, files.exit]) {
    if (file !== '') {
      rmSync(file, { force: true });
    }
  }
  const helper = helperFor(assembly);
  const piped = (stream: unknown): StreamKind => (stream === 'pipe' ? 'pipe' : 'ignore');
  const stdio = Array.isArray(options.stdio) ? options.stdio : [];
  const child = new HelpedChild(
    {
      kinds: [piped(stdio[0]), piped(stdio[1]), piped(stdio[2])],
      separateErrors: how.separateErrors === true,
      outputFile: how.outputFile,
    },
    options.signal,
  );
  child.errorFile = files.error;
  if (files.stop !== '') {
    child.stopFile = files.stop;
  }
  const environment = {
    ...(options.env ?? process.env),
    ...(how.desktop === undefined ? {} : { [DESKTOP_VARIABLE]: how.desktop }),
  };
  const wrapper = throughHelper(
    { ...how, streams: child.streams, environment: environmentBlock(environment) },
    command,
    args,
    files,
    assembly,
  );
  helper.give(child, requestFor(wrapper.args));
  return {
    child,
    files,
    stop: () => {
      if (files.stop === '') {
        child.kill();
      } else {
        writeFileSync(files.stop, '');
      }
    },
    pid: () => helperPid(files.pid),
  };
}

function environmentBlock(environment: NodeJS.ProcessEnv): string {
  return Object.entries(environment)
    .filter((entry): entry is [string, string] => entry[1] !== undefined)
    .toSorted(([one], [other]) => one.toUpperCase().localeCompare(other.toUpperCase()))
    .map(([name, value]) => `${name}=${value}\0`)
    .join('');
}

function requestFor(files: readonly string[]): string {
  return files.map((file) => Buffer.from(file, 'utf8').toString('base64')).join(' ');
}
