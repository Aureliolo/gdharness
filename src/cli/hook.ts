import { existsSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import { text } from 'node:stream/consumers';
import { staleClassNames } from '../class-cache.js';
import { Refusal } from '../errors.js';
import { runOperation } from '../headless.js';
import { asParams, readArray, readString } from '../tool-args.js';
import { engine } from './engine.js';

function editedScript(event: string): string | null {
  const parsed = asParams(JSON.parse(event));
  const file = readString(asParams(parsed['tool_input'] ?? {}), 'file_path');
  if (!file?.endsWith('.gd')) {
    return null;
  }
  return resolve(readString(parsed, 'cwd') ?? '.', file);
}

function projectHolding(script: string): string | null {
  for (let at = dirname(script); ; at = dirname(at)) {
    if (existsSync(join(at, 'project.godot'))) {
      return at;
    }
    if (dirname(at) === at) {
      return null;
    }
  }
}

export async function hook(): Promise<void> {
  const script = editedScript(await text(process.stdin));
  const projectPath = script === null || !existsSync(script) ? null : projectHolding(script);
  if (script === null || projectPath === null) {
    return;
  }
  const godot = await engine(projectPath);
  if (staleClassNames(projectPath).length > 0) {
    await runOperation(godot, 'refresh_class_cache', {}, projectPath);
  }
  const path = `res://${relative(projectPath, script).replaceAll('\\', '/')}`;
  const checked = await runOperation(godot, 'check_scripts', { paths: [path] }, projectPath);
  if (!checked.ok) {
    throw new Refusal(`${path} was not checked: ${checked.message}`);
  }
  const errors = (readArray(checked.payload, 'scripts') ?? []).flatMap(
    (entry) => readArray(asParams(entry), 'errors') ?? [],
  );
  if (errors.length === 0) {
    return;
  }
  console.error(`${path} does not compile:`);
  for (const error of errors) {
    const { line, message } = asParams(error);
    console.error(
      typeof line === 'number' && line > 0 ? `  line ${line}: ${String(message)}` : `  ${String(message)}`,
    );
  }
  // Claude Code hands a hook's standard error to the model on exit 2 alone.
  process.exitCode = 2;
}
