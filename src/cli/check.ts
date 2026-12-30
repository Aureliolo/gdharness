import { Refusal } from '../errors.js';
import { runOperation } from '../headless.js';
import { projectFiles } from '../project-scan.js';
import { asParams, readArray } from '../tool-args.js';
import { projectArgument } from './arguments.js';
import { compileFaults } from './compile-faults.js';
import { engine, rebuildClassList } from './engine.js';

export async function check(): Promise<void> {
  const projectPath = projectArgument(1);
  const godot = await engine(projectPath);
  await rebuildClassList(godot, projectPath);
  const paths = projectFiles(projectPath, ['.gd']).map((script) => `res://${script}`);
  if (paths.length === 0) {
    console.log('no script to check');
    return;
  }
  const checked = await runOperation(godot, 'check_scripts', { paths }, projectPath);
  if (!checked.ok) {
    throw new Refusal(`the scripts were not checked: ${checked.message}`);
  }
  const failed = readArray(checked.payload, 'scripts') ?? [];
  for (const entry of failed) {
    const path = String(asParams(entry)['path']);
    console.error(compileFaults(path, readArray(asParams(entry), 'errors') ?? []));
  }
  console.log(`${String(paths.length)} scripts checked, ${String(failed.length)} with errors`);
  process.exitCode = failed.length === 0 ? 0 : 1;
}
