#!/usr/bin/env node

import { existsSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { serverServing } from './bridge-announce.js';
import { editorOpenOptionsOf, holdTheEditors, openTheEditor } from './editor-open.js';
import { sayWaitsTo, withoutASlot } from './engine-slots.js';
import { letWindowsReportCrashes } from './error-mode.js';
import { EngineUsageError, Refusal } from './errors.js';
import { GodotLocator } from './godot-path.js';
import {
  type Candidate,
  candidates,
  connect,
  disconnect,
  displayPath,
  dropFormerEntry,
  formerEntry,
  type Group,
  groupByFile,
  HARNESSES,
  type Harness,
  harnessById,
  harnessNote,
  type Launch,
  launchFor,
  mainCheckoutOf,
  recordedEnginePath,
  registered,
  servedProject,
  unconnectedNote,
  worktreeCheckoutsOf,
} from './harnesses.js';
import { type HeadlessEngine, type HeadlessOutcome, runOperation } from './headless.js';
import { defectReport } from './issues.js';
import { lspOptionsOf, runLspBridge } from './lsp-bridge.js';
import { nearest } from './nearest.js';
import { commandProjectRefusal, isSameDirectory } from './paths.js';
import { editorsOfProjectIn, processTree } from './process-children.js';
import { Ask, interactive } from './prompt.js';
import { DEBUG_MODE, ownLine } from './server-version.js';
import {
  autoloadIsOurs,
  disablePlugins,
  EDITOR_PLUGINS,
  editorUpgradeNote,
  enablePlugins,
  inspectProject,
  installAddons,
  installedAddonsDigest,
  installedEditorDigest,
  loaderState,
  RUNTIME_AUTOLOAD,
  RUNTIME_SCRIPT,
  removeAddons,
  removeLoader,
  runtimeEntryIsCurrent,
  setRuntime,
  shippedListedRunner,
  shippedOperationsScript,
  worktreeAddonVersion,
  writeLoader,
} from './setup.js';
import { everySkillDirectory, removeSkill, skillDirectories, writeSkill } from './skill.js';
import { runSpreadCommand, spreadOptionsOf } from './spread-run.js';
import { testOptionsOf } from './suite-options.js';
import { wholeTreeSaid } from './suite-passes.js';
import { writeRefusedResult } from './suite-report.js';
import { runTestCommand } from './suite-run.js';
import { getLocalVersion } from './version.js';
import { prepareWholeExits } from './whole-exit.js';

const args = process.argv.slice(2);
const command = args[0];

class UsageError extends Refusal {}

function projectArgument(at: number): string {
  const named = args.slice(at).find((value) => !value.startsWith('--'));
  const projectPath = resolve(named ?? '.');
  const refused = commandProjectRefusal(projectPath);
  if (refused !== null) {
    throw new UsageError(refused);
  }
  return projectPath;
}

async function engine(projectPath?: string, flag?: string): Promise<HeadlessEngine> {
  const locator = new GodotLocator();
  if (flag !== undefined) {
    const named = await locator.judge(flag);
    if (!named.ok) {
      throw engineRefusal(GodotLocator.refusal(named, { argument: '--godot' }));
    }
    return headlessAt(named.path);
  }
  const located = await locator.find();
  if (located.ok) {
    return headlessAt(located.path);
  }
  return await engineFromConfig(locator, located, projectPath);
}

function headlessAt(godotPath: string): HeadlessEngine {
  return { godotPath, script: shippedOperationsScript(), debug: DEBUG_MODE };
}

function engineRefusal(refusal: { message: string; advice: readonly string[] }): UsageError {
  return new UsageError(`${refusal.message} ${refusal.advice.join('. ')}.`);
}

async function engineFromConfig(
  locator: GodotLocator,
  located: Extract<Awaited<ReturnType<GodotLocator['find']>>, { ok: false }>,
  projectPath: string | undefined,
): Promise<HeadlessEngine> {
  const recorded =
    located.named === null && projectPath !== undefined ? recordedEnginePath(projectPath) : null;
  if (recorded !== null && projectPath !== undefined) {
    const judged = await locator.judge(recorded);
    if (!judged.ok) {
      throw engineRefusal(GodotLocator.refusal(judged, { config: projectPath }));
    }
    return headlessAt(judged.path);
  }
  const mainCheckout =
    located.named === null && projectPath !== undefined ? mainCheckoutOf(projectPath) : null;
  const theirs = mainCheckout === null ? null : recordedEnginePath(mainCheckout);
  if (mainCheckout === null || theirs === null) {
    throw engineRefusal(GodotLocator.refusal(located));
  }
  const judged = await locator.judge(theirs);
  if (!judged.ok) {
    throw engineRefusal(GodotLocator.refusal(judged, { config: mainCheckout }));
  }
  console.error(
    `engine: ${judged.path}, which the harness config of ${mainCheckout} names. This project is a git worktree of it`,
  );
  return headlessAt(judged.path);
}

function said(outcome: HeadlessOutcome, what: string): void {
  if (!outcome.ok) {
    throw new Refusal(`${what}: ${outcome.message}`);
  }
  for (const entry of outcome.messages) {
    console.error(`  engine ${entry.severity}: ${entry.text}`);
  }
}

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

async function registerRuntime(godot: HeadlessEngine, projectPath: string): Promise<void> {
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

const COMMANDS = [
  'setup',
  'upgrade',
  'uninstall',
  'harnesses',
  'doctor',
  'runtime',
  'classes',
  'test',
  'lsp',
  'editor',
  'version',
  'help',
] as const;

const SETUP_FLAGS = new Set(['--runtime', '--no-runtime', '--no-connect', '--no-skill', '--json', '--yes']);

function unknownOption(flag: string): UsageError {
  const known = [...SETUP_FLAGS, ...HARNESSES.map((harness) => `--${harness.id}`)];
  const [close] = nearest(
    flag.slice(2),
    known.map((name) => name.slice(2)),
  );
  const offered = close === undefined ? '' : ` Did you mean --${close}?`;
  return new UsageError(
    `Unknown option ${flag}.${offered} ${ownLine('help')}  lists each command's flags, and  ${ownLine('harnesses')}  lists the harness flags.`,
  );
}

function asksForHelp(): boolean {
  const own = args.slice(1);
  const handedOn = own.indexOf('--');
  return (handedOn === -1 ? own : own.slice(0, handedOn)).some((arg) => arg === '--help' || arg === '-h');
}

function namedHarnesses(): readonly Harness[] {
  const flags = args.filter((arg) => arg.startsWith('--') && !SETUP_FLAGS.has(arg));
  return flags.map((flag) => {
    const harness = harnessById(flag.slice(2));
    if (harness === undefined) {
      throw unknownOption(flag);
    }
    return harness;
  });
}

function offer(candidate: Candidate): { question: string; fallback: boolean } {
  const { harness, reason } = candidate;
  if (reason === 'machine-wide') {
    return {
      question: `${harness.name} is on this machine and has no project-level config. Write ${displayPath(harness)}? That affects every project you open with it.`,
      fallback: false,
    };
  }
  if (reason === 'installed') {
    return { question: `${harness.name} is installed. Set it up for this project?`, fallback: true };
  }
  return { question: `${harness.name} is set up here. Add gdharness to it?`, fallback: true };
}

async function chosenHarnesses(
  projectPath: string,
  ask: Ask,
): Promise<{ harnesses: readonly Harness[]; skipped: readonly Candidate[] }> {
  const named = namedHarnesses();
  if (named.length > 0) {
    return { harnesses: named, skipped: [] };
  }

  const offered = candidates(projectPath);
  if (!interactive() || args.includes('--yes')) {
    return {
      harnesses: offered.filter((one) => one.reason === 'configured').map((one) => one.harness),
      skipped: offered.filter((one) => one.reason !== 'configured'),
    };
  }

  const picked: Harness[] = [];
  for (const candidate of offered) {
    const { question, fallback } = offer(candidate);
    if (await ask.confirm(question, fallback)) {
      picked.push(candidate.harness);
    }
  }
  return { harnesses: picked, skipped: [] };
}

function reportSkipped(candidate: Candidate): void {
  const { harness, reason } = candidate;
  console.log(
    reason === 'machine-wide'
      ? `${harness.name}: found, not touched. Its config is machine-wide. Pass --${harness.id} to write it.`
      : `${harness.name}: installed, not touched. Pass --${harness.id} to set it up here.`,
  );
}

type Connection = { readonly kind: 'byHand' } | { readonly kind: 'written'; readonly from: string | null };

function reportConnection(group: Group, launch: Launch, projectPath: string): Connection {
  const who = group.harnesses.map((harness) => harness.name).join(', ');
  const written = connect(group.writer, projectPath, launch);
  if (written.action === 'command') {
    console.log(`${who}: run  ${(written.command ?? []).join(' ')}`);
    return { kind: 'byHand' };
  }
  if (written.action === 'snippet') {
    console.log(`${who}: put this in ${written.path}`);
    for (const line of (written.snippet ?? '').split('\n')) {
      console.log(`  ${line}`);
    }
    return { kind: 'byHand' };
  }
  console.log(`${who}: ${written.action} ${written.path}`);
  if (written.tookFrom !== undefined) {
    const { path, served } = written.tookFrom;
    const elsewhere =
      served === null || isSameDirectory(served, projectPath)
        ? ''
        : `. It served ${served}, so run setup --${group.writer.id} there too`;
    console.log(`  took the old gdharness entry out of ${path}${elsewhere}`);
  }
  if (written.wasLaunchedBy !== undefined) {
    console.log(`  it was launched by  ${written.wasLaunchedBy}`);
    console.log(`  now by              ${[launch.command, ...launch.args].join(' ')}`);
  }
  for (const harness of group.harnesses) {
    if (harness.manual !== undefined) {
      console.log(`  ${harness.name}: ${harness.manual}`);
    }
  }
  return { kind: 'written', from: written.wasLaunchedBy ?? null };
}

function nextSteps(
  projectPath: string,
  withRuntime: boolean,
  connected: boolean,
  wasConnected: boolean,
): void {
  const editor = 'Restart an open editor, or open the project.';
  const agent = wasConnected
    ? 'Reconnect the MCP server in your harness, so it spawns this version.'
    : 'Restart your agent in this folder.';
  console.log('\nTwo things this cannot do for you:');
  console.log(`  1. ${connected ? agent : 'Connect an agent, with a command listed below.'}`);
  console.log(`  2. ${editor}${connected ? ' Then editor_status should answer.' : ''}`);
  if (withRuntime && loaderState(projectPath) !== 'missing') {
    console.log(
      `\nThe runtime autoload names res://${RUNTIME_AUTOLOAD.path}, which brings up the runtime the runtime_*\ntools talk to in a debug build that has the addon. It does nothing in a clone without addons/,\nand a release export leaves it out. Commit it with project.godot.`,
    );
  }
}

async function rebuildClassList(godot: HeadlessEngine, projectPath: string): Promise<void> {
  const refreshed = await runOperation(godot, 'refresh_class_cache', {}, projectPath);
  said(refreshed, 'rebuilding the class list');
  if (refreshed.ok) {
    console.log(`class list rebuilt: ${String(refreshed.payload['classes'])} classes`);
  }
}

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

async function connectHarnesses(godot: HeadlessEngine, projectPath: string): Promise<boolean> {
  const launch = launchFor(getLocalVersion(), godot.godotPath, projectPath);
  const ask = new Ask();
  let chosen: { harnesses: readonly Harness[]; skipped: readonly Candidate[] };
  try {
    chosen = await chosenHarnesses(projectPath, ask);
  } finally {
    ask.close();
  }
  for (const group of groupByFile(chosen.harnesses, projectPath)) {
    reportConnection(group, launch, projectPath);
  }
  for (const candidate of chosen.skipped) {
    reportSkipped(candidate);
  }
  if (!args.includes('--no-skill')) {
    const directories = skillDirectories(chosen.harnesses, projectPath, existsSync);
    for (const written of writeSkill(directories, getLocalVersion())) {
      console.log(`skill: ${written.replaced ? 'replaced' : 'written'} ${written.path}`);
    }
  }
  return chosen.harnesses.length > 0 || HARNESSES.some((harness) => servesProject(harness, projectPath));
}

function servesProject(harness: Harness, projectPath: string): boolean {
  const served = servedProject(harness, projectPath);
  return served !== null && isSameDirectory(served, projectPath);
}

async function setup(): Promise<void> {
  const projectPath = projectArgument(1);
  const withRuntime = !args.includes('--no-runtime');
  const godot = await withoutASlot(async () => await installIntoProject(projectPath, withRuntime));

  const wasConnected = HARNESSES.some(
    (harness) =>
      servesProject(harness, projectPath) ||
      (harness.scope === 'project' && registered(harness, projectPath)),
  );
  const connected = args.includes('--no-connect') || (await connectHarnesses(godot, projectPath));

  doctorReport(projectPath);
  if (!args.includes('--json')) {
    nextSteps(projectPath, withRuntime, connected, wasConnected);
    if (!connected) {
      console.log(`\n${unconnectedNote(projectPath, getLocalVersion())}`);
    }
  }
}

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

async function removeRuntimeParts(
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

async function uninstall(): Promise<void> {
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

async function upgrade(): Promise<void> {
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

  const launch = launchFor(version, godot.godotPath, projectPath);
  const already = harnessesToRepin(projectPath, namedHarnesses());
  const repinned = repinHarnesses(already, launch, projectPath);
  for (const copy of writeSkill(skillDirectories(already, projectPath, existsSync), version)) {
    console.log(`skill: ${copy.replaced ? 'replaced' : 'written'} ${copy.path}`);
  }

  console.log(`\nOn ${version}. What is left for you:`);
  const tree = await processTree();
  console.log(
    editorUpgradeNote(
      digestBefore !== null && digestBefore === installedEditorDigest(projectPath),
      tree === undefined ? null : editorsOfProjectIn(tree, projectPath),
    ),
  );
  const serving = await serverServing(projectPath);
  console.log(
    harnessNote(
      repinned,
      [launch.command, ...launch.args].join(' '),
      serving === null ? null : { server: serving, isThisVersion: serving.version === version },
    ),
  );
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
    const took = reportConnection(group, launch, projectPath);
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

function runtimeAutoloadLine(report: ReturnType<typeof inspectProject>): string {
  const loader = report.runtimeLoaderAutoload;
  const named = report.runtimeAutoloadPath;
  const shipped = {
    current: '',
    differs: ', which differs from the one this gdharness ships',
    missing: ', which is not in this project',
  }[loaderState(report.projectPath)];
  if (loader !== null) {
    return `registered through res://${loader.path}, as ${loader.name}${loader.exists ? '' : ', and that file is not in this project'}`;
  }
  if (named === `res://${RUNTIME_AUTOLOAD.path}`) {
    return `registered through ${named}, the loader gdharness ships${shipped}`;
  }
  if (named === `res://${RUNTIME_SCRIPT}`) {
    return `registered as the addon's own script, ${named}`;
  }
  return named === null ? 'not registered' : `registered through ${named}, this project's own`;
}

function printDoctorReport(report: ReturnType<typeof inspectProject>): void {
  for (const addon of report.addons) {
    console.log(
      `addons/${addon.name}: ${addon.installed ? `installed, ${addon.version ?? 'unknown version'}${addon.current ? '' : ' (not this version)'}` : 'missing'}`,
    );
  }
  console.log(`editor plugins enabled: ${report.pluginsEnabled.join(', ') || 'none'}`);
  console.log(`runtime autoload: ${runtimeAutoloadLine(report)}`);
  console.log(
    report.classCacheExists
      ? `class cache: ${report.staleClasses.length === 0 ? 'current' : `stale for ${report.staleClasses.join(', ')}`}`
      : 'class cache: missing',
  );
  for (const { name, path } of report.ignoredAutoloads) {
    console.log(
      `autoload ${name}: res://${path} is ignored by git, so a clone has it only once the project's own install step has put it there`,
    );
  }
  for (const problem of report.problems) {
    console.log(`problem: ${problem}`);
  }
}

function doctorReport(projectPath: string): void {
  const report = inspectProject(projectPath);
  if (args.includes('--json')) {
    console.log(JSON.stringify(report, null, 2));
  } else {
    printDoctorReport(report);
  }
  if (report.problems.length > 0) {
    process.exitCode = 1;
  }
}

async function runtime(): Promise<void> {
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

async function classes(): Promise<void> {
  const projectPath = projectArgument(1);
  const godot = await engine(projectPath);
  const outcome = await runOperation(godot, 'refresh_class_cache', {}, projectPath);
  said(outcome, 'rebuilding the class list');
  if (outcome.ok) {
    console.log(JSON.stringify(outcome.payload, null, 2));
  }
}

async function editorOpen(): Promise<void> {
  if (args[1] === 'hold') {
    const started = Number(args[4]);
    await holdTheEditors(args[2] ?? '', Number(args[3]), started > 0 ? started : null);
    return;
  }
  const options = editorOpenOptionsOf(args.slice(1), process.cwd());
  const outcome = await openTheEditor(
    options,
    (await engine(options.projectPath)).godotPath,
    fileURLToPath(import.meta.url),
  );
  if ('refused' in outcome) {
    throw new Refusal(outcome.refused);
  }
  if ('running' in outcome) {
    console.log(
      `The editor of ${options.projectPath} is already running as pid ${String(outcome.running)}. Nothing was opened.`,
    );
    return;
  }
  const until = options.start.until;
  const held =
    until === null
      ? ''
      : outcome.unheld === null
        ? ` It saves and quits once pid ${String(until)} has gone.`
        : ` Nothing will close it when pid ${String(until)} goes: ${outcome.unheld}`;
  console.log(`Opened the editor of ${options.projectPath} as pid ${String(outcome.opened)}.${held}`);
}

function printHarnesses(): void {
  const width = Math.max(...HARNESSES.map((harness) => harness.name.length));
  for (const scope of ['project', 'home'] as const) {
    console.log(
      scope === 'project'
        ? 'Configured inside the project. Written when set up here, or when named.'
        : '\nNo project-level config exists for these, so they are written only when named.',
    );
    for (const harness of HARNESSES.filter((known) => known.scope === scope)) {
      console.log(`  --${harness.id.padEnd(24)}${harness.name.padEnd(width + 2)}${displayPath(harness)}`);
    }
  }
}

function printHelp(): void {
  console.log(
    `
gdharness v${getLocalVersion()}, a harness for driving a Godot 4 project from an agent

Usage:
  gdharness                          Start the MCP server (default)
  gdharness setup [project] [--no-runtime] [--no-connect] [--no-skill] [--yes] [--<harness>]
                                     Install the addons into the project, enable the editor
                                     ones, register the runtime autoload unless --no-runtime,
                                     and rebuild the class list. Then register the server with your
                                     harnesses: the ones you name by flag, or, at a terminal,
                                     whichever are found here or on this machine, one question
                                     each. With no terminal and no flags it writes the ones this
                                     project already uses and names the rest. --yes skips the
                                     questions and does the same. Nothing outside the project is
                                     written without a flag or a typed yes. It also writes the
                                     gdharness skill into .agents/skills, unless --no-skill.
  gdharness upgrade [project]        Reinstall the addons at this version and re-pin every config
                                     that already names gdharness. Asks nothing, and touches no
                                     other config. Then reconnect the MCP server, and restart an
                                     open editor when the upgrade output asks for it.
  gdharness uninstall [project] [--<harness>]
                                     Remove the addons, the editor plugins, the runtime
                                     autoload, the skill and gdharness's entry in every config
                                     it can parse. Other servers in those files are
                                     untouched. A machine-wide config may serve another project,
                                     so it is named rather than edited unless you ask by flag.
  gdharness harnesses                Every harness, its flag and the file it reads
  gdharness doctor [project] [--json]
                                     Check the install and name each problem. Exits 1 if there
                                     is one
  gdharness runtime on|off [project] Register or remove the runtime autoload. A release export
                                     leaves it out
  gdharness classes [project]        Rebuild .godot/global_script_class_cache.cfg from disk
  gdharness test [project] [suite ...] [--engines N] [--slots DIR] [--slot-count N]
                 [--silence S] [--deadline S] [--memory-budget GB] [--tests DIR] [--changed-only]
                 [--reach-also PATH] [--whole-tree] [--import] [--godot PATH] [--godot-version V]
                 [--order reversed|named|SEED] [--print-output] [--verbose] [--engine-arg ARG ...]
                 [--cores N] [--keep-slower-than S] [--result FILE] [--times FILE] [--runner]
                                     Run the project's gdUnit4 suites over several engines and
                                     judge every line they print: exit 1 on a failing case, an
                                     engine error no case declared, a case that never finished
                                     or a leak at exit. A suite is a script, a directory, or
                                     script.gd:test_case for one case. --changed-only leaves out
                                     suites that passed on exactly the files their engine loaded,
                                     all unchanged, and still compiles every script. --whole-tree
                                     names each script that makes suites depend on every file,
                                     with the line, and runs nothing. --print-output prints what
                                     every engine printed, for a benchmark run by hand. --verbose
                                     starts every engine verbose, so a leak at exit is named.
                                     --engine-arg gives every engine one entry of project_test's
                                     engineArgs, so --time-scale 20 is two. Every run names the
                                     engine that held the most private memory. --memory-budget
                                     ends an engine holding more than GB gigabytes of it.
                                     --keep-slower-than keeps the log of each engine that ran a
                                     case past S seconds, in a passing run too, and names it in
                                     the result as slowCases. --result writes the outcome, each
                                     suite's time and every problem as JSON. --times
                                     deals by and records into FILE instead of the project's own
                                     times. --runner prints the shipped runner's path.
                                     https://aureliolo.github.io/gdharness/test-runs.html has the
                                     rest.
  gdharness spread [project] SCENE [--workers N] [--slots DIR] [--slot-count N] [--silence S]
                   [--deadline S] [--godot PATH] [--godot-version V] [--cores N] [-- ARGS]
                                     Play a bench scene's runs over several headless engines,
                                     each in an engine slot, then gather every run's outcome in
                                     run order and print the bench's table: exit 1 when a worker
                                     failed or did not play its whole share. The bench asks
                                     GdhShare.outcomes for each arm's runs. ARGS go to every
                                     engine. https://aureliolo.github.io/gdharness/spread.html has
                                     the rest.
  gdharness lsp [project] [--port N] [--wait S]
                                     Bridge a stdio LSP client to the GDScript language server
                                     of the project's open editor, which it never starts: the
                                     port named, else GDHARNESS_LSP_PORT, else the one each
                                     editor of the project records, else 6005. Waits S seconds
                                     (20) for one serving this project. Exit 1 when none does.
  gdharness editor open [project] [--hidden [--draws]] [--silent] [--until PID]
                                     Open the project's editor as editor_launch open does, unless
                                     one is running. --until PID: the editor saves and quits once
                                     that process has gone. Exit 1 when it could not be opened.
  gdharness version                  Show the installed version
  gdharness help                     Show this help

The project defaults to the directory you are in, and has to hold a project.godot either way.
Godot is found through GODOT_PATH, else in the usual places.
Where this says gdharness, run  ${ownLine('')}
Docs: https://aureliolo.github.io/gdharness
`.trim(),
  );
}

function checkFlags(): void {
  for (const flag of args.slice(1).filter((arg) => arg.startsWith('--'))) {
    if (!SETUP_FLAGS.has(flag) && harnessById(flag.slice(2)) === undefined) {
      throw unknownOption(flag);
    }
  }
}

async function test(): Promise<void> {
  const rest = args.slice(1);
  if (rest.includes('--runner')) {
    console.log(shippedListedRunner());
    return;
  }
  const options = testOptionsOf(rest, process.cwd());
  if (options.wholeTree) {
    for (const line of wholeTreeSaid(options)) {
      console.log(line);
    }
    return;
  }
  const startedAt = Date.now();
  try {
    const godotPath = (await engine(options.projectPath, options.godotPath ?? undefined)).godotPath;
    process.exitCode = await runTestCommand(options, godotPath);
  } catch (error) {
    writeRefusedResult(options, startedAt, error);
    throw error;
  }
}

async function spread(): Promise<void> {
  const options = spreadOptionsOf(args.slice(1), process.cwd());
  const godotPath = (await engine(options.projectPath, options.godotPath ?? undefined)).godotPath;
  process.exitCode = await runSpreadCommand(options, godotPath);
}

async function ranOwnOptionsCommand(): Promise<boolean> {
  if (command !== undefined && asksForHelp()) {
    printHelp();
    return true;
  }
  if (command === 'test') {
    await test();
    return true;
  }
  if (command === 'spread') {
    await spread();
    return true;
  }
  if (command === 'lsp') {
    // Exited rather than returned: the piped standard input holds the process open.
    process.exit(await runLspBridge(lspOptionsOf(args.slice(1), process.cwd())));
  }
  if (command === 'editor') {
    await editorOpen();
    return true;
  }
  return false;
}

function ranPrintingCommand(name: string): boolean {
  switch (name) {
    case 'harnesses':
      printHarnesses();
      return true;
    case 'version':
    case '--version':
    case '-v':
      console.log(`gdharness v${getLocalVersion()}`);
      return true;
    case 'help':
    case '--help':
    case '-h':
      printHelp();
      return true;
    default:
      return false;
  }
}

async function main(): Promise<void> {
  await letWindowsReportCrashes();
  await prepareWholeExits();
  if (command !== undefined) {
    // Standard error, because the LSP bridge's standard output is its protocol.
    sayWaitsTo((line) => {
      console.error(`gdharness: ${line}`);
    });
  }
  if (await ranOwnOptionsCommand()) {
    return;
  }
  checkFlags();
  switch (command) {
    case undefined: {
      const { runGodotServer } = await import('./server.js');
      await runGodotServer();
      return;
    }
    case 'setup':
      await setup();
      return;
    case 'doctor':
      doctorReport(projectArgument(1));
      return;
    case 'runtime':
      await withoutASlot(runtime);
      return;
    case 'classes':
      await classes();
      return;
    case 'upgrade':
      await withoutASlot(upgrade);
      return;
    case 'uninstall':
      await withoutASlot(uninstall);
      return;
    default: {
      if (ranPrintingCommand(command)) {
        return;
      }
      const [close] = nearest(command, [...COMMANDS]);
      const offered = close === undefined ? '' : ` Did you mean ${close}?`;
      throw new UsageError(`Unknown command: ${command}.${offered} Run  ${ownLine('help')}.`);
    }
  }
}

await main().catch((error: unknown) => {
  if (error instanceof Refusal) {
    console.error('gdharness:', error.message);
    process.exit(error instanceof UsageError || error instanceof EngineUsageError ? 2 : 1);
  }
  console.error(defectReport(`gdharness ${command ?? 'server'}`, error));
  process.exit(1);
});
