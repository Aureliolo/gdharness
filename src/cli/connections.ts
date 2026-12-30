import { existsSync } from 'node:fs';
import { relative } from 'node:path';
import { connect, entryBlock } from '../harness-connect.js';
import { type Candidate, candidates, displayPath, type Group, groupByFile } from '../harness-detection.js';
import type { Launch } from '../harness-entry.js';
import { launchFor } from '../harness-entry.js';
import { servedProject } from '../harness-recorded.js';
import { HARNESSES, type Harness } from '../harnesses.js';
import type { HeadlessEngine } from '../headless.js';
import { isSameDirectory } from '../paths.js';
import { Ask, interactive } from '../prompt.js';
import { inGitOrIgnored } from '../setup.js';
import { skillDirectories, writeSkill } from '../skill.js';
import { getLocalVersion } from '../version.js';
import { args, namedHarnesses } from './arguments.js';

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
  if (!interactive() || args.includes('--yes') || args.includes('--dry-run')) {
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

function reportApprovals(group: Group): void {
  for (const harness of group.harnesses) {
    if (harness.manual !== undefined) {
      console.log(`  ${harness.name}: ${harness.manual}`);
    }
  }
}

export function reportConnection(
  group: Group,
  launch: Launch,
  projectPath: string,
  { upgrading = false }: { readonly upgrading?: boolean } = {},
): Connection {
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
  if (!(upgrading && written.action === 'replaced')) {
    reportApprovals(group);
  }
  return { kind: 'written', from: written.wasLaunchedBy ?? null };
}

function nameAsLocal(group: Group, projectPath: string): void {
  const file = relative(projectPath, group.path).replaceAll('\\', '/');
  if (!inGitOrIgnored(projectPath, file)) {
    console.log(`  keep ${file} out of git, since it holds this machine's engine and project paths`);
  }
}

export async function previewConnections(godot: HeadlessEngine, projectPath: string): Promise<void> {
  const launch = launchFor(getLocalVersion(), godot.godotPath, projectPath);
  const ask = new Ask();
  const { harnesses, skipped } = await chosenHarnesses(projectPath, ask).finally(() => {
    ask.close();
  });
  for (const group of groupByFile(harnesses, projectPath)) {
    const who = group.harnesses.map((harness) => harness.name).join(', ');
    console.log(`${who}: would add this to ${group.path}, replacing any gdharness entry there`);
    for (const line of entryBlock(group.writer, launch).split('\n')) {
      console.log(`  ${line}`);
    }
  }
  for (const candidate of skipped) {
    reportSkipped(candidate);
  }
  if (!args.includes('--no-skill')) {
    for (const directory of skillDirectories(harnesses, projectPath, existsSync)) {
      console.log(`skill: would write ${directory}`);
    }
  }
}

export async function connectHarnesses(godot: HeadlessEngine, projectPath: string): Promise<boolean> {
  const launch = launchFor(getLocalVersion(), godot.godotPath, projectPath);
  const ask = new Ask();
  let chosen: { harnesses: readonly Harness[]; skipped: readonly Candidate[] };
  try {
    chosen = await chosenHarnesses(projectPath, ask);
  } finally {
    ask.close();
  }
  for (const group of groupByFile(chosen.harnesses, projectPath)) {
    const { kind } = reportConnection(group, launch, projectPath);
    if (kind === 'written' && group.writer.scope === 'project') {
      nameAsLocal(group, projectPath);
    }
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

export function servesProject(harness: Harness, projectPath: string): boolean {
  const served = servedProject(harness, projectPath);
  return served !== null && isSameDirectory(served, projectPath);
}
