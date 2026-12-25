import assert from 'node:assert/strict';
import { existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { ANSWERED, ASIDE, BEGUN, RESUMED, WAITING } from '../../../src/headless.js';
import { type SpawnSyncReturns, spawnSyncHidden } from '../../../src/spawn.js';

type ScriptRun = SpawnSyncReturns<string> & { ms: number };

export function runScript(
  godotPath: string,
  projectDir: string,
  scriptPath: string,
  extraArgs: string[] = [],
): ScriptRun {
  const began = performance.now();
  const run = spawnSyncHidden(
    godotPath,
    ['--headless', '--path', projectDir, '--script', scriptPath, ...extraArgs],
    {
      encoding: 'utf8',
      timeout: 180000,
    },
  );
  return { ...run, ms: Math.round(performance.now() - began) };
}

export function failedRun(
  name: string,
  run: { status: number | null; signal: string | null; ms: number },
  output: string,
): Error {
  const said = output.trim() === '' ? 'it printed nothing' : output.trim();
  return new Error(`${name} failed (${run.status ?? run.signal}) after ${run.ms} ms:\n${said}`);
}

export function assertNoEngineErrors(label: string, output: string, expected: readonly RegExp[] = []): void {
  const errors = output
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => /^(USER )?(SCRIPT ERROR|ERROR|WARNING):/.test(line));
  const unexpected = errors.filter((line) => !expected.some((pattern) => pattern.test(line)));
  assert.equal(unexpected.length, 0, `${label} hit engine errors or warnings:\n${unexpected.join('\n')}`);
  // An error provoked on purpose that stops appearing means the check no longer reaches the engine.
  for (const pattern of expected) {
    assert.ok(
      errors.some((line) => pattern.test(line)),
      `${label} should have made the engine report ${pattern}:\n${errors.join('\n')}`,
    );
  }
}

export function runOperation(
  godotPath: string,
  projectDir: string,
  operation: string,
  params: unknown,
  scriptPath?: string,
): unknown {
  const run = runOperationScript(godotPath, projectDir, operation, params, scriptPath);
  const output = `${run.stdout}\n${run.stderr}`;

  if (run.status !== 0) {
    throw failedRun(operation, run, output);
  }
  let aside = false;
  const complaints = run.stderr
    .split(/\r?\n/)
    .filter((line) => {
      const said = line.trim();
      if (said === ASIDE || said === RESUMED) {
        aside = said === ASIDE;
        return false;
      }
      return !aside && ![ANSWERED, WAITING, BEGUN].includes(said);
    })
    .join('\n')
    .trim();
  assert.equal(complaints, '', `${operation} succeeded but wrote to stderr:\n${run.stderr.trim()}`);
  assert.ok(run.answer !== null, `${operation} wrote no answer:\n${output.trim()}`);
  return run.answer;
}

interface OperationRun {
  status: number | null;
  signal: NodeJS.Signals | null;
  stdout: string;
  stderr: string;
  ms: number;
  answer: unknown;
}

export function runOperationScript(
  godotPath: string,
  projectDir: string,
  operation: string,
  params: unknown,
  scriptPath?: string,
): OperationRun {
  const paramsPath = join(projectDir, 'operation-params.json');
  const answerPath = join(projectDir, 'operation-answer.json');
  writeFileSync(paramsPath, JSON.stringify(params));
  rmSync(answerPath, { force: true });

  const script = scriptPath ?? join(projectDir, 'operations', 'godot_operations.gd');
  const run = runScript(godotPath, projectDir, script, [operation, `@file:${paramsPath}`, answerPath]);
  const answer = existsSync(answerPath) ? (JSON.parse(readFileSync(answerPath, 'utf8')) as unknown) : null;
  rmSync(answerPath, { force: true });
  return {
    status: run.status,
    signal: run.signal,
    stdout: run.stdout,
    stderr: run.stderr,
    ms: run.ms,
    answer,
  };
}

export function runRefusedOperation(
  godotPath: string,
  projectDir: string,
  operation: string,
  params: unknown,
): OperationRun {
  return runOperationScript(godotPath, projectDir, operation, params);
}
