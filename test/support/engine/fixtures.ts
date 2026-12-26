import assert from 'node:assert/strict';
import { cpSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { get, lastJsonLine } from '../json.js';
import { reservePort } from '../server.js';
import { assertNoEngineErrors, failedRun, runScript } from './scripts.js';

const PROVOKED: Readonly<Record<string, readonly RegExp[]>> = {
  runtime_change: [
    /^ERROR: Error calling method from 'callv': 'Node::take': Cannot convert argument 1 from Object to Object\.$/,
    /^ERROR: noisy said so$/,
    /^WARNING: noisy only warned$/,
    /^ERROR: Attempted to assign an object into a TypedArray(, that does not inherit from| of incompatible type) 'GDScript'\.$/,
    /^ERROR: Unable to convert array index 0 from (["'])Object\1 to \1Object\1\.$/,
    /^ERROR: Attempted to assign an object into a TypedDictionary\.Value(, that does not inherit from| of incompatible type) 'GDScript'\.$/,
    /^ERROR: Unable to convert value at key (["'])a\1 from (["'])Object\2 to \2Object\2\.$/,
    /^ERROR: health cannot go below zero$/,
    /^WARNING: level is high$/,
  ],
  reload_script: [/^SCRIPT ERROR: Parse Error: Expected parameter name\.$/],
  runtime_clips: [/^ERROR: Parameter "t" is null\.$/],
  shader_include_cache: [/^ERROR: Shader compilation failed\.$/],
  bridge_turned_away: [/ is another project's server, /, / already serves another editor, /],
};

export const SHUT_PORT = 'GDHARNESS_TEST_SHUT_PORT';
process.env[SHUT_PORT] = String(await reservePort());

export function runFixture(godotPath: string, projectDir: string, name: string): unknown {
  const scriptPath = join(projectDir, `${name}.gd`);
  cpSync(join('test', 'support', 'gd', `${name}.gd`), scriptPath);
  const modules = join('test', 'support', 'gd', name);
  if (existsSync(modules)) {
    cpSync(modules, join(projectDir, name), { recursive: true });
  }
  for (const shared of ['checked.gd', 'runtime_click_base.gd', 'runtime_stage.gd']) {
    cpSync(join('test', 'support', 'gd', shared), join(projectDir, shared));
  }

  const run = runScript(godotPath, projectDir, scriptPath);
  const output = `${run.stdout}\n${run.stderr}`;
  if (run.status !== 0) {
    throw failedRun(name, run, output);
  }
  console.log(`fixture ${name} took ${(run.ms / 1000).toFixed(1)}s`);
  assertNoEngineErrors(name, output, PROVOKED[name]);
  const payload = lastJsonLine(run.stdout, name);
  assert.equal(get(payload, 'ok'), true, `${name} should report success JSON`);
  return payload;
}
