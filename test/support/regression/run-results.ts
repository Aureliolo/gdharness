import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { RunResult } from '../../../src/suite-run.js';
import { get } from '../json.js';
import { isRecord } from '../json-rpc.js';
import { resolveGodotPath } from './scene-projects.js';

/** Whether [param value] has the fields of a run result the cases read, each of its kind. */
function isRunResult(value: unknown): value is RunResult {
  return (
    isRecord(value) &&
    typeof value['passed'] === 'boolean' &&
    typeof value['seconds'] === 'number' &&
    Array.isArray(value['problems']) &&
    Array.isArray(value['suites']) &&
    value['suites'].every((suite) => typeof get(suite, 'path') === 'string') &&
    Array.isArray(value['engines']) &&
    value['engines'].every(isRecord)
  );
}

/** The run result a test command wrote to [param file], or an assertion failure naming it. */
export function readRunResult(file: string): RunResult {
  const parsed: unknown = JSON.parse(readFileSync(file, 'utf8'));
  assert.ok(isRunResult(parsed), `${file} holds no run result: ${JSON.stringify(parsed)}`);
  return parsed;
}

/** The lane file of an engine's folder, or null where there is none. */
export function laneFileOf(directory: string): { lane: number; pid: number } | null {
  try {
    const said: unknown = JSON.parse(readFileSync(join(directory, 'lane.json'), 'utf8'));
    const lane = get(said, 'lane');
    const pid = get(said, 'pid');
    return typeof lane === 'number' && typeof pid === 'number' ? { lane, pid } : null;
  } catch {
    return null;
  }
}

/** Godot and gdUnit4 for the test command's regressions, or null when either is missing. */
export function commandTestEngines(): { godotPath: string; gdunit: string } | null {
  const godotPath = resolveGodotPath();
  const gdunit = process.env['GDUNIT4_PATH'];
  if (!godotPath || !gdunit || !existsSync(join(gdunit, 'bin', 'GdUnitCmdTool.gd'))) {
    if (process.env['GDHARNESS_REQUIRE_GODOT']) {
      throw new Error('GDHARNESS_REQUIRE_GODOT is set and GODOT_PATH or GDUNIT4_PATH names nothing usable.');
    }
    console.log('test command regression skipped (Godot or gdUnit4 not found)');
    return null;
  }
  return { godotPath, gdunit };
}
