import { readFileSync } from 'node:fs';
import type { Link } from '../netplay/relay.js';
import type { exportedBuild, resolveWithinProject } from '../paths.js';
import { parseProjectGodot } from '../resources.js';
import type { OperationParams } from '../tool-args.js';
import type { AnnounceBudget, EndedRun } from './game-announce.js';
import type { RunEnvironment } from './project-checks.js';
import type { ScanWait } from './scan-wait.js';

export function mainSceneOf(projectFile: string): string | null {
  const scene = parseProjectGodot(readFileSync(projectFile, 'utf8'))['application']?.['run/main_scene'];
  return typeof scene === 'string' && scene !== '' ? scene : null;
}

export function needsItsOwnProcess(asked: RunEnvironment): boolean {
  return asked.savesIn !== undefined || asked.env !== undefined;
}

export interface RunBase {
  args: OperationParams;
  op: string;
  project: { value: { path: string; file: string } };
  suites: string[] | null;
  scene: string | undefined;
  sceneToRun: ReturnType<typeof resolveWithinProject> | null;
}

export interface RunExported extends RunBase {
  exported: ReturnType<typeof exportedBuild> | null;
}

export interface RunOptions extends RunExported {
  engineCalls: boolean;
  own: string[];
  given: string[];
  flags: readonly string[];
}

export interface RunEngine extends RunOptions {
  asked: RunEnvironment;
  otherGodot: string | undefined;
  engine: { value: string; note: string | null; version?: string };
}

export interface RunReady extends RunEngine {
  refreshed: readonly string[];
  scanned: ScanWait;
  sceneArgument: string | null;
  link?: Link | undefined;
}

export interface RunPlayed extends RunReady {
  ended: EndedRun | null;
  alreadyPlaying: Set<number>;
  wereHereFirst: { pid: number; protocol: number | null }[];
  headless: boolean;
  runtimeWaitMs: AnnounceBudget;
  editorWouldPlay: boolean;
  silent: boolean;
  silentOnlyHere: boolean;
  profiled: boolean;
  stopOnError: boolean;
}
