import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { join, relative, sep } from 'node:path';
import { sweepRunDirectories } from './run-directories.js';
import { shippedListedRunner } from './setup.js';

export const SUITES_SCENE = 'addons/gdharness_tests/suites.tscn';

const STARTED_AT = Date.now();

export function hasSuitesScene(projectPath: string): boolean {
  return existsSync(join(projectPath, SUITES_SCENE));
}

export function suitesSceneArgs(projectPath: string, suites: readonly string[]): string[] {
  const runs = join(projectPath, '.godot', 'gdharness', 'suite-scenes');
  sweepRunDirectories(runs);
  const directory = join(runs, `${String(STARTED_AT)}-${String(process.pid)}`);
  mkdirSync(directory, { recursive: true });
  const suitesFile = join(directory, 'suites.txt');
  writeFileSync(suitesFile, `${suites.join('\n')}\n`);
  return [
    '--gdh-runner',
    shippedListedRunner(),
    '--suites-in',
    suitesFile,
    '--html-report-off',
    '--junit-report-off',
    '--compile-together',
    '--gdh-gdunit',
    '-c',
    // A headless run is refused by gdUnit4 without it.
    '--ignoreHeadlessMode',
    // Named from res://, since gdUnit4 reads a path starting with a slash as one under res://.
    '-rd',
    `res://${relative(projectPath, join(directory, 'reports')).split(sep).join('/')}`,
    '-rc',
    '1',
  ];
}
