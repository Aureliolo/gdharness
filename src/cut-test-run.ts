import { existsSync, mkdirSync, readFileSync, rmSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { isRecord, isStringList } from './records.js';
import { writeWhole, writeWholeAsync } from './whole-file.js';

interface FailingSuite {
  readonly path: string;
  readonly errors: number;
  readonly failures: number;
  readonly failed: readonly string[];
}

export interface CutTestRun {
  readonly cutAt: string;
  readonly paths: readonly string[];
  readonly suitesFinished?: readonly string[];
  readonly suitesFailing?: readonly FailingSuite[];
  readonly suiteRunning?: string;
}

function keptAt(projectPath: string): string {
  return join(projectPath, '.godot', 'gdharness-reports', 'cut-run.json');
}

export function keepCutTestRun(projectPath: string, run: CutTestRun): void {
  const path = keptAt(projectPath);
  try {
    mkdirSync(dirname(path), { recursive: true });
    writeWhole(path, `${JSON.stringify(run, null, 2)}\n`);
  } catch {
    // Nothing kept.
  }
}

export async function keepCutTestRunAsync(projectPath: string, run: CutTestRun): Promise<void> {
  const path = keptAt(projectPath);
  try {
    mkdirSync(dirname(path), { recursive: true });
    await writeWholeAsync(path, `${JSON.stringify(run, null, 2)}\n`);
  } catch {
    // Nothing kept.
  }
}

export function takeCutTestRun(projectPath: string): CutTestRun | null {
  const path = keptAt(projectPath);
  if (!existsSync(path)) {
    return null;
  }
  try {
    const parsed: unknown = JSON.parse(readFileSync(path, 'utf8'));
    rmSync(path, { force: true });
    return cutTestRunOf(parsed);
  } catch {
    rmSync(path, { force: true });
    return null;
  }
}

function isFailingSuite(value: unknown): value is FailingSuite {
  return (
    isRecord(value) &&
    typeof value['path'] === 'string' &&
    typeof value['errors'] === 'number' &&
    typeof value['failures'] === 'number' &&
    isStringList(value['failed'])
  );
}

function cutTestRunOf(kept: unknown): CutTestRun | null {
  if (!isRecord(kept)) {
    return null;
  }
  const { cutAt, paths, suitesFinished, suitesFailing, suiteRunning } = kept;
  if (typeof cutAt !== 'string' || !isStringList(paths)) {
    return null;
  }
  return {
    cutAt,
    paths,
    ...(isStringList(suitesFinished) ? { suitesFinished } : {}),
    ...(Array.isArray(suitesFailing) ? { suitesFailing: suitesFailing.filter(isFailingSuite) } : {}),
    ...(typeof suiteRunning === 'string' ? { suiteRunning } : {}),
  };
}

export function cutTestRunNote(run: CutTestRun): string {
  const finished = run.suitesFinished?.length ?? 0;
  const failing = run.suitesFailing?.length ?? 0;
  const got =
    finished === 0
      ? 'before any suite had finished'
      : `after ${finished === 1 ? 'one suite' : `${finished} suites`} had finished${failing === 0 ? '' : finished === 1 ? ', with failures' : `, ${failing} of them with failures`}`;
  return `The test run before this one in this project, of ${run.paths.join(', ')}, was cut off by its client at ${run.cutAt} ${got}${run.suiteRunning === undefined ? '' : `, while ${run.suiteRunning} was running`}. What it finished is under previousRunCut.`;
}
