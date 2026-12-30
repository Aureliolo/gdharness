import { existsSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { registered } from '../harness-connect.js';
import { unconnectedNote } from '../harness-notes.js';
import { HARNESSES } from '../harnesses.js';
import type { HeadlessEngine } from '../headless.js';
import { installMergeDriver, previewMergeDriver, requireRepository } from '../merge-driver.js';
import {
  EDITOR_PLUGINS,
  enablePlugins,
  installAddons,
  loaderState,
  RUNTIME_AUTOLOAD,
  shippedAddonsDirectory,
} from '../setup.js';
import { getLocalVersion } from '../version.js';
import { args, projectArgument } from './arguments.js';
import { connectHarnesses, previewConnections, servesProject } from './connections.js';
import { doctorReport } from './doctor.js';
import { engine, rebuildClassList, said } from './engine.js';
import { registerRuntime } from './runtime.js';

async function installIntoProject(projectPath: string, withRuntime: boolean): Promise<HeadlessEngine> {
  const found = await engine(projectPath);
  for (const addon of installAddons(projectPath)) {
    console.log(`${addon.replaced ? 'replaced' : 'installed'} ${addon.path}`);
  }
  const enabled = await enablePlugins(found, projectPath, EDITOR_PLUGINS);
  for (const [index, outcome] of enabled.entries()) {
    const name = EDITOR_PLUGINS[index] ?? '';
    said(outcome, `enabling ${name}`);
    console.log(`${name}: ${outcome.ok ? String(outcome.payload['action']) : 'failed'}`);
  }
  if (withRuntime) {
    await registerRuntime(found, projectPath);
  }
  await rebuildClassList(found, projectPath);
  return found;
}

function nextSteps(
  projectPath: string,
  withRuntime: boolean,
  connected: boolean,
  wasConnected: boolean,
  commitLoader: boolean,
): void {
  const editor = 'Restart an open editor, or open the project.';
  const agent = wasConnected
    ? 'Reconnect the MCP server in your harness, so it spawns this version.'
    : 'Restart your agent in this folder.';
  console.log(`\n${commitLoader ? 'Three' : 'Two'} things this cannot do for you:`);
  console.log(`  1. ${connected ? agent : 'Connect an agent, with a command listed below.'}`);
  console.log(`  2. ${editor}${connected ? ' Then editor_status should answer.' : ''}`);
  if (commitLoader) {
    console.log(
      `  3. Commit res://${RUNTIME_AUTOLOAD.path} with project.godot, since git does not carry it yet.`,
    );
  }
  if (withRuntime && loaderState(projectPath) !== 'missing') {
    console.log(
      `\nThe runtime autoload names res://${RUNTIME_AUTOLOAD.path}, which brings up the runtime the runtime_*\ntools talk to in a debug build that has the addon. It does nothing in a clone without addons/,\nand a release export leaves it out.${commitLoader ? '' : ' Commit it with project.godot.'}`,
    );
  }
}

async function previewSetup(projectPath: string, withRuntime: boolean, merge: boolean): Promise<void> {
  const godot = await engine(projectPath);
  console.log('Nothing is written. Without --dry-run, setup would:');
  for (const addon of readdirSync(shippedAddonsDirectory())) {
    const there = existsSync(join(projectPath, 'addons', addon));
    console.log(`  ${there ? 'replace' : 'install'} addons/${addon}`);
  }
  console.log(`  enable ${EDITOR_PLUGINS.join(', ')} in project.godot`);
  if (withRuntime) {
    console.log(
      `  register the ${RUNTIME_AUTOLOAD.name} autoload in project.godot and write res://${RUNTIME_AUTOLOAD.path}`,
    );
  }
  console.log('  rebuild .godot/global_script_class_cache.cfg');
  if (merge) {
    for (const line of previewMergeDriver(projectPath)) {
      console.log(`  ${line}`);
    }
  }
  if (!args.includes('--no-connect')) {
    await previewConnections(godot, projectPath);
  }
}

export async function setup(): Promise<void> {
  const projectPath = projectArgument(1);
  const withRuntime = !args.includes('--no-runtime');
  const merge = args.includes('--merge');
  if (merge) {
    requireRepository(projectPath);
  }
  if (args.includes('--dry-run')) {
    await previewSetup(projectPath, withRuntime, merge);
    return;
  }
  const godot = await installIntoProject(projectPath, withRuntime);
  if (merge) {
    installMergeDriver(projectPath);
    console.log('merge driver: set in git config and .gitattributes. Commit .gitattributes.');
  }

  const wasConnected = HARNESSES.some(
    (harness) =>
      servesProject(harness, projectPath) ||
      (harness.scope === 'project' && registered(harness, projectPath)),
  );
  const connected = args.includes('--no-connect') || (await connectHarnesses(godot, projectPath));

  const { commitLoader } = doctorReport(projectPath, { settingUp: true });
  if (!args.includes('--json')) {
    nextSteps(projectPath, withRuntime, connected, wasConnected, commitLoader);
    console.log(
      '\nTo list fewer tools, set GDHARNESS_TOOLS in the server entry: lean, or families such as scene,editor.',
    );
    if (!connected) {
      console.log(`\n${unconnectedNote(projectPath, getLocalVersion())}`);
    }
  }
}
