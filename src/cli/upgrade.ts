import { existsSync } from 'node:fs';
import { serverServing } from '../bridge-announce.js';
import { worktreeCheckoutsOf } from '../checkouts.js';
import { formerEntry, registered } from '../harness-connect.js';
import { groupByFile } from '../harness-detection.js';
import type { Launch } from '../harness-entry.js';
import { launchFor } from '../harness-entry.js';
import { harnessNote } from '../harness-notes.js';
import { servedProject } from '../harness-recorded.js';
import { HARNESSES, type Harness } from '../harnesses.js';
import { runOperation } from '../headless.js';
import { refreshMergeDriver } from '../merge-driver.js';
import { isSameDirectory } from '../paths.js';
import { editorsOfProjectIn, processTree } from '../process-children.js';
import { ownLine } from '../server-version.js';
import {
  EDITOR_PLUGINS,
  editorUpgradeNote,
  enablePlugins,
  inspectProject,
  installAddons,
  installedAddonsDigest,
  installedEditorDigest,
  worktreeAddonVersion,
} from '../setup.js';
import { skillDirectories, writeSkill } from '../skill.js';
import { getLocalVersion } from '../version.js';
import { namedHarnesses, projectArgument, UsageError } from './arguments.js';
import { reportConnection } from './connections.js';
import { engine, said } from './engine.js';
import { registerRuntime } from './runtime.js';

export async function upgrade(): Promise<void> {
  const projectPath = projectArgument(1);
  const version = getLocalVersion();
  const before = inspectProject(projectPath);
  const present = installedAddon(before, projectPath);
  const godot = await engine(projectPath);
  console.log(
    present.version === version
      ? `already ${version}, reinstalling`
      : `${present.version ?? 'an unmarked copy'} -> ${version}`,
  );

  const digestBefore = installedEditorDigest(projectPath);
  const addonsBefore = installedAddonsDigest(projectPath);
  reinstallAddons(projectPath);
  const sameAddons = addonsBefore !== null && addonsBefore === installedAddonsDigest(projectPath);
  const toEnable = EDITOR_PLUGINS.filter((name) => !before.pluginsEnabled.includes(name));
  const enabled = await enablePlugins(godot, projectPath, toEnable);
  for (const [index, outcome] of enabled.entries()) {
    said(outcome, `enabling ${toEnable[index] ?? ''}`);
  }
  if (before.runtimeAutoload) {
    await registerRuntime(godot, projectPath);
  }
  if (sameAddons) {
    console.log('class list: left as it was, since the addons are the same code as before');
  } else {
    said(await runOperation(godot, 'refresh_class_cache', {}, projectPath), 'rebuilding the class list');
  }

  if (refreshMergeDriver(projectPath)) {
    console.log(`merge driver: now runs ${version}`);
  }

  const launch = launchFor(version, godot.godotPath, projectPath);
  const already = harnessesToRepin(projectPath, namedHarnesses());
  const repinned = repinHarnesses(already, launch, projectPath);
  for (const copy of writeSkill(skillDirectories(already, projectPath, existsSync), version)) {
    console.log(`skill: ${copy.replaced ? 'replaced' : 'written'} ${copy.path}`);
  }

  console.log(`\nOn ${version}. What is left for you:`);
  const tree = await processTree();
  const editorNote = editorUpgradeNote(
    digestBefore !== null && digestBefore === installedEditorDigest(projectPath),
    tree === undefined ? null : editorsOfProjectIn(tree, projectPath),
  );
  const serving = await serverServing(projectPath);
  console.log(
    harnessNote(
      repinned,
      [launch.command, ...launch.args].join(' '),
      serving === null ? null : { server: serving, isThisVersion: serving.version === version },
    ),
  );
  console.log(editorNote);
  nameTrailingWorktrees(projectPath, version);
}

function installedAddon(
  report: ReturnType<typeof inspectProject>,
  projectPath: string,
): ReturnType<typeof inspectProject>['addons'][number] {
  const present = report.addons.find((addon) => addon.installed);
  if (present === undefined) {
    const where = projectPath === process.cwd() ? '' : ` ${projectPath}`;
    throw new UsageError(
      `gdharness is not installed in ${projectPath}. Run  ${ownLine(`setup${where}`)}  instead.`,
    );
  }
  return present;
}

function reinstallAddons(projectPath: string): void {
  for (const addon of installAddons(projectPath)) {
    console.log(`${addon.replaced ? 'replaced' : 'installed'} ${addon.path}`);
    if (!addon.replaced) {
      console.log(
        `  addons/${addon.name}/ is new to this project: a .gitignore entry or export filter naming gdharness's addons one by one has to name it too`,
      );
    }
  }
}

function movesHere(harness: Harness, projectPath: string, named: readonly Harness[]): boolean {
  const former = formerEntry(harness, projectPath);
  if (former === null) {
    return false;
  }
  const { served } = former;
  return named.includes(harness) || (served !== null && isSameDirectory(served, projectPath));
}

function harnessesToRepin(projectPath: string, named: readonly Harness[]): Harness[] {
  return HARNESSES.filter((harness) => {
    if (movesHere(harness, projectPath, named)) {
      return true;
    }
    if (!registered(harness, projectPath)) {
      return false;
    }
    if (harness.scope !== 'home' || named.includes(harness)) {
      return true;
    }
    const serves = servedProject(harness, projectPath);
    if (serves !== null && isSameDirectory(serves, projectPath)) {
      return true;
    }
    console.log(
      `${harness.name}: left alone. Its config is machine-wide and ${serves === null ? 'names no project' : `serves ${serves}`}. Pass --${harness.id} to point it at this one.`,
    );
    return false;
  });
}

function repinHarnesses(
  already: readonly Harness[],
  launch: Launch,
  projectPath: string,
): { moved: string[]; written: number; byHand: number } {
  const moved: string[] = [];
  let written = 0;
  let byHand = 0;
  for (const group of groupByFile(already, projectPath)) {
    const took = reportConnection(group, launch, projectPath, { upgrading: true });
    if (took.kind === 'byHand') {
      byHand += 1;
      continue;
    }
    written += 1;
    if (took.from !== null && !moved.includes(took.from)) {
      moved.push(took.from);
    }
  }
  return { moved, written, byHand };
}

function nameTrailingWorktrees(projectPath: string, version: string): void {
  const trailing = worktreeCheckoutsOf(projectPath).flatMap((path) => {
    const held = worktreeAddonVersion(path);
    return held === undefined || held === version ? [] : [{ path, version: held }];
  });
  if (trailing.length === 0) {
    return;
  }
  console.log(
    '\nGit worktrees of this project keep untracked addons of their own, which this upgrade does not reach:',
  );
  for (const worktree of trailing) {
    console.log(
      `  ${worktree.path}: ${worktree.version ?? 'an unmarked copy'}. Run  ${ownLine(`upgrade ${worktree.path}`)}`,
    );
  }
}
