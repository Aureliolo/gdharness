import { rmSync } from 'node:fs';
import { disconnect, dropFormerEntry, formerEntry, registered } from '../harness-connect.js';
import { HARNESSES, type Harness } from '../harnesses.js';
import type { HeadlessEngine } from '../headless.js';
import { removeMergeDriver } from '../merge-driver.js';
import { editorsOfProjectIn, processTree } from '../process-children.js';
import {
  ADDONS,
  disablePlugins,
  EDITOR_PLUGINS,
  inspectProject,
  projectState,
  RUNTIME_AUTOLOAD,
  removeAddons,
} from '../setup.js';
import { everySkillDirectory, removeSkill } from '../skill.js';
import { countGoneFilesOf } from '../uid-cache.js';
import { namedHarnesses, projectArgument } from './arguments.js';
import { engine, rebuildClassList, said } from './engine.js';
import { removeRuntimeParts } from './runtime.js';

function disconnectHarness(harness: Harness, wasNamed: boolean, projectPath: string): void {
  if (harness.scope === 'home' && !wasNamed) {
    if (registered(harness, projectPath)) {
      console.log(
        `${harness.name}: left alone. Its config is machine-wide and may serve another project. Pass --${harness.id} to remove it.`,
      );
    }
    return;
  }
  const former = formerEntry(harness, projectPath);
  if (former !== null) {
    if (wasNamed) {
      dropFormerEntry(harness, former);
      console.log(`${harness.name}: took the old gdharness entry out of ${former.path}`);
    } else {
      console.log(
        `${harness.name}: left alone ${former.path}. Its entry is machine-wide and may serve another project. Pass --${harness.id} to remove it.`,
      );
    }
  }
  const removal = disconnect(harness, projectPath);
  if (removal.action === 'absent') {
    return;
  }
  if (removal.action === 'manual') {
    console.log(
      removal.command === undefined
        ? `${harness.name}: take gdharness out of ${removal.path} by hand.`
        : `${harness.name}: run  ${removal.command.join(' ')}`,
    );
    return;
  }
  console.log(`${harness.name}: ${removal.action} ${removal.path}`);
}

async function disableEnabledPlugins(
  godot: HeadlessEngine,
  projectPath: string,
  pluginsEnabled: readonly string[],
): Promise<string[]> {
  const enabled = EDITOR_PLUGINS.filter((name) => pluginsEnabled.includes(name));
  const disabled = await disablePlugins(godot, projectPath, enabled);
  for (const [index, outcome] of disabled.entries()) {
    const name = enabled[index] ?? '';
    said(outcome, `disabling ${name}`);
    console.log(`${name}: ${outcome.ok ? String(outcome.payload['action']) : 'failed'}`);
  }
  return enabled;
}

function isOwnFile(path: string): boolean {
  return (
    path === `res://${RUNTIME_AUTOLOAD.path}` ||
    ADDONS.some((name) => path.startsWith(`res://addons/${name}/`))
  );
}

async function removeProjectState(projectPath: string): Promise<boolean> {
  const state = projectState(projectPath);
  if (state.length === 0) {
    return false;
  }
  const tree = await processTree();
  if (tree === undefined || editorsOfProjectIn(tree, projectPath).length > 0) {
    const why =
      tree === undefined
        ? 'whether an editor of this project is open could not be read'
        : 'an editor of this project is open';
    console.log(
      `left gdharness's own files in .godot, since ${why}. Close the editor and run uninstall again to delete them.`,
    );
    return false;
  }
  for (const path of state) {
    rmSync(path, { recursive: true, force: true });
    console.log(`removed ${path}`);
  }
  return true;
}

export async function uninstall(): Promise<void> {
  const projectPath = projectArgument(1);
  countGoneFilesOf(isOwnFile);
  const before = inspectProject(projectPath);
  const holds =
    before.addons.some((addon) => addon.installed) ||
    before.runtimeAutoloadPath !== null ||
    EDITOR_PLUGINS.some((name) => before.pluginsEnabled.includes(name));
  const godot = holds ? await engine(projectPath) : null;

  const named = namedHarnesses();
  const from = named.length > 0 ? named : HARNESSES;

  for (const harness of from) {
    disconnectHarness(harness, named.length > 0, projectPath);
  }

  for (const directory of removeSkill(everySkillDirectory(projectPath, HARNESSES), projectPath)) {
    console.log(`skill: removed ${directory}`);
  }

  const enabled =
    godot === null ? [] : await disableEnabledPlugins(godot, projectPath, before.pluginsEnabled);
  await removeRuntimeParts(godot, projectPath, before);

  const addons = removeAddons(projectPath);
  for (const path of addons) {
    console.log(`removed ${path}`);
  }
  if (addons.length > 0 && godot !== null) {
    await rebuildClassList(godot, projectPath);
  }

  const mergeRemoved = removeMergeDriver(projectPath);
  if (mergeRemoved) {
    console.log('merge driver: taken out of .gitattributes and git config');
  }

  const stateRemoved = await removeProjectState(projectPath);

  const anything =
    mergeRemoved ||
    stateRemoved ||
    addons.length > 0 ||
    before.runtimeAutoloadPath !== null ||
    enabled.length > 0;
  console.log(
    anything
      ? '\nReconnect your harness so it stops spawning a server that is no longer installed.'
      : '\nNothing of gdharness was in this project.',
  );
}
