import { resolve } from 'node:path';
import { Refusal } from '../errors.js';
import { HARNESSES, type Harness, harnessById } from '../harnesses.js';
import { nearest } from '../nearest.js';
import { commandProjectRefusal } from '../paths.js';
import { ownLine } from '../server-version.js';

export const args = process.argv.slice(2);

export class UsageError extends Refusal {}

export function projectArgument(at: number): string {
  const named = args.slice(at).find((value) => !value.startsWith('--'));
  const projectPath = resolve(named ?? '.');
  const refused = commandProjectRefusal(projectPath);
  if (refused !== null) {
    throw new UsageError(refused);
  }
  return projectPath;
}

const SETUP_FLAGS = new Set([
  '--runtime',
  '--no-runtime',
  '--no-connect',
  '--no-skill',
  '--json',
  '--yes',
  '--merge',
]);

function unknownOption(flag: string): UsageError {
  const known = [...SETUP_FLAGS, ...HARNESSES.map((harness) => `--${harness.id}`)];
  const [close] = nearest(
    flag.slice(2),
    known.map((name) => name.slice(2)),
  );
  const offered = close === undefined ? '' : ` Did you mean --${close}?`;
  return new UsageError(
    `Unknown option ${flag}.${offered} ${ownLine('help')}  lists each command's flags, and  ${ownLine('harnesses')}  lists the harness flags.`,
  );
}

export function namedHarnesses(): readonly Harness[] {
  const flags = args.filter((arg) => arg.startsWith('--') && !SETUP_FLAGS.has(arg));
  return flags.map((flag) => {
    const harness = harnessById(flag.slice(2));
    if (harness === undefined) {
      throw unknownOption(flag);
    }
    return harness;
  });
}

export function checkFlags(): void {
  for (const flag of args.slice(1).filter((arg) => arg.startsWith('--'))) {
    if (!SETUP_FLAGS.has(flag) && harnessById(flag.slice(2)) === undefined) {
      throw unknownOption(flag);
    }
  }
}

export function asksForHelp(): boolean {
  const own = args.slice(1);
  const handedOn = own.indexOf('--');
  return (handedOn === -1 ? own : own.slice(0, handedOn)).some((arg) => arg === '--help' || arg === '-h');
}
