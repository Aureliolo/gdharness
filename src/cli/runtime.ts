import { existsSync } from 'node:fs';
import { dirname, join } from 'node:path';
import type { HeadlessEngine } from '../headless.js';
import { ownLine } from '../server-version.js';
import {
  autoloadIsOurs,
  inspectProject,
  loaderState,
  RUNTIME_AUTOLOAD,
  RUNTIME_SCRIPT,
  removeLoader,
  runtimeEntryIsCurrent,
  setRuntime,
  writeLoader,
} from '../setup.js';
import { args, projectArgument, UsageError } from './arguments.js';
import { engine, said } from './engine.js';

function useTheShippedLoader(name: string, path: string): string {
  return `gdharness ships a loader that does the same: take the ${name} entry out of project.godot's [autoload] and delete res://${path}, then run  ${ownLine('runtime on')}  in a shell, which writes res://${RUNTIME_AUTOLOAD.path} and points ${RUNTIME_AUTOLOAD.name} at it`;
}

function registrationLine(named: string | null, before: ReturnType<typeof loaderState>): string {
  const at = `res://${RUNTIME_AUTOLOAD.path}`;
  if (named === null) {
    return `${RUNTIME_AUTOLOAD.name} autoload registered at ${at}, the loader gdharness ships`;
  }
  if (named === `res://${RUNTIME_SCRIPT}`) {
    return `${RUNTIME_AUTOLOAD.name} autoload moved from the addon's own script to ${at}, the loader gdharness ships, so a build without addons/ no longer boots with a missing script`;
  }
  return `${RUNTIME_AUTOLOAD.name} autoload already registered at ${at}${before === 'current' ? '' : before === 'missing' ? ', and the loader written, since it was not there' : ', and the loader written again, since it differed from the one gdharness ships'}`;
}

async function registerOurRuntime(
  godot: HeadlessEngine,
  projectPath: string,
  named: string | null,
): Promise<void> {
  const before = loaderState(projectPath);
  if (runtimeEntryIsCurrent(projectPath)) {
    writeLoader(projectPath);
  } else {
    said(await setRuntime(godot, projectPath, true), 'registering the runtime autoload');
  }
  console.log(registrationLine(named, before));
  if (before !== 'current') {
    console.log(`  commit res://${RUNTIME_AUTOLOAD.path} with project.godot, since the entry names it`);
  }
  if (before === 'missing') {
    console.log(
      `  a debug export carries ${dirname(RUNTIME_AUTOLOAD.path)}/. A check or export filter that keeps unknown top-level folders out of a debug pack has to allow it`,
    );
  }
}

export async function registerRuntime(godot: HeadlessEngine, projectPath: string): Promise<void> {
  const report = inspectProject(projectPath);
  const named = report.runtimeAutoloadPath;
  const loader = report.runtimeLoaderAutoload;
  if (named === null && loader !== null) {
    console.log(
      `${loader.name} autoload already names res://${loader.path}, which is this project bringing the runtime up its own way, so ${RUNTIME_AUTOLOAD.name} was not added: a second entry would bring it up twice.`,
    );
    console.log(`  ${useTheShippedLoader(loader.name, loader.path)}`);
    return;
  }
  if (autoloadIsOurs(named)) {
    await registerOurRuntime(godot, projectPath, named);
    return;
  }
  const path = (named ?? '').replace(/^res:\/\//, '');
  console.log(`${RUNTIME_AUTOLOAD.name} autoload left at ${named}, which this project registers itself`);
  if (!existsSync(join(projectPath, path))) {
    console.log('  that file is not in this project, so it boots with a missing script');
  }
  console.log(`  ${useTheShippedLoader(RUNTIME_AUTOLOAD.name, path)}`);
}

export async function runtime(): Promise<void> {
  const state = args[1];
  if (state !== 'on' && state !== 'off') {
    throw new UsageError(
      `gdharness runtime takes on or off${state === undefined ? '' : `, not ${state}`}. Example: ${ownLine('runtime on path/to/project')}`,
    );
  }
  const projectPath = projectArgument(2);
  const godot = await engine(projectPath);
  if (state === 'on') {
    await registerRuntime(godot, projectPath);
    return;
  }
  const before = inspectProject(projectPath);
  const loader = before.runtimeLoaderAutoload;
  if (before.runtimeAutoloadPath === null) {
    console.log(`${RUNTIME_AUTOLOAD.name} autoload is not registered, so there was nothing to remove`);
    if (loader !== null) {
      console.log(
        `  ${loader.name} names res://${loader.path}, which brings the runtime up its own way. That line is this project's, not this tool's, so nothing here has changed it: whatever that file decides about a release build still decides it.`,
      );
    }
    return;
  }
  const hadLoader = loaderState(projectPath) !== 'missing';
  said(await setRuntime(godot, projectPath, false), 'turning the runtime off');
  console.log(
    `${RUNTIME_AUTOLOAD.name} autoload removed${hadLoader ? `, with res://${RUNTIME_AUTOLOAD.path}` : ''}`,
  );
  if (loader !== null) {
    console.log(
      `  ${loader.name} still names res://${loader.path}, which brings the runtime up its own way: this command has not touched it, so whatever that file decides about a release build still decides it`,
    );
  }
}

export async function removeRuntimeParts(
  godot: HeadlessEngine | null,
  projectPath: string,
  before: ReturnType<typeof inspectProject>,
): Promise<void> {
  if (before.runtimeAutoloadPath !== null && godot !== null) {
    const hadLoader = loaderState(projectPath) !== 'missing';
    said(await setRuntime(godot, projectPath, false), 'removing the runtime autoload');
    console.log(
      `${RUNTIME_AUTOLOAD.name} autoload removed${hadLoader ? `, with res://${RUNTIME_AUTOLOAD.path}` : ''}`,
    );
  } else if (loaderState(projectPath) === 'current' && removeLoader(projectPath)) {
    console.log(`removed res://${RUNTIME_AUTOLOAD.path}, which no autoload named`);
  }
  const loader = before.runtimeLoaderAutoload;
  if (loader !== null && loader.name !== RUNTIME_AUTOLOAD.name) {
    console.log(
      `${loader.name} names res://${loader.path}, which brings the runtime up its own way. That line is this project's, so it is left in place. The addon it brings up is gone now, so take the entry out unless that file does nothing without it.`,
    );
  }
}
