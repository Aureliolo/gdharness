/**
 * gdUnit4 suites played as a scene, so the engine's script profiler sees them. `-s` runs, as
 * `gdharness test` does, never attach the profiler. The scene is given the runner and a file of suites.
 */
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { join, relative, sep } from 'node:path';
import { sweepRunDirectories } from './engine-launch.js';
import { shippedListedRunner } from './setup.js';

export const SUITES_SCENE = 'addons/gdharness_tests/suites.tscn';

const STARTED_AT = Date.now();

export function hasSuitesScene(projectPath: string): boolean {
  return existsSync(join(projectPath, SUITES_SCENE));
}

/**
 * The game arguments playing [param suites] in the suites scene. The suites file and reports live in
 * one directory per server, overwritten by each start, since a start ends the run before it.
 */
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
    // As gdharness test runs them, so a profile shows a test engine's start-up cost.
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
