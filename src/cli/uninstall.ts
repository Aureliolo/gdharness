import { disconnect, dropFormerEntry, formerEntry, registered } from '../harness-connect.js';
import { HARNESSES, type Harness } from '../harnesses.js';
import type { HeadlessEngine } from '../headless.js';
import { disablePlugins, EDITOR_PLUGINS, inspectProject, removeAddons } from '../setup.js';
import { everySkillDirectory, removeSkill } from '../skill.js';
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

export async function uninstall(): Promise<void> {
  const projectPath = projectArgument(1);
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

  const anything = addons.length > 0 || before.runtimeAutoloadPath !== null || enabled.length > 0;
  console.log(
    anything
      ? '\nReconnect your harness so it stops spawning a server that is no longer installed.'
      : '\nNothing of gdharness was in this project.',
  );
}
