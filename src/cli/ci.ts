import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import { errorCode, Refusal } from '../errors.js';
import { GodotLocator } from '../godot-path.js';
import { ProjectScripts, TEST_DIRECTORIES, type TestRunner } from '../project-scripts.js';
import { ownLine } from '../server-version.js';
import { gdUnit4Unusable, testRunnerOf, testRunnerUnusable } from '../setup.js';
import { getLocalVersion } from '../version.js';
import { args, projectArgument } from './arguments.js';
import { engine } from './engine.js';

const WORKFLOW = '.github/workflows/gdharness.yml';

const CHECKOUT = 'actions/checkout@3d3c42e5aac5ba805825da76410c181273ba90b1 # v7.0.1';
const SETUP_NODE = 'actions/setup-node@8fccf151e3ba8038c300f83b40c8fd1e94f9c5ce # v7.2.0';

function repositoryRoot(projectPath: string): string {
  for (let at = projectPath; ; at = dirname(at)) {
    if (existsSync(join(at, '.git'))) {
      return at;
    }
    if (dirname(at) === at) {
      return projectPath;
    }
  }
}

function releaseTag(godotVersion: string): string {
  const stable = /^(\d+(?:\.\d+)+)\.stable\./.exec(godotVersion)?.[1];
  if (stable === undefined) {
    throw new Refusal(
      `The workflow downloads an official Godot release, and ${godotVersion} is not a stable one. Set GODOT_PATH to a stable release and run  ${ownLine('ci')}  again.`,
    );
  }
  return `${stable}-stable`;
}

function hasSuites(projectPath: string, runner: TestRunner): boolean {
  const roots = TEST_DIRECTORIES.filter((root) => existsSync(join(projectPath, root)));
  const scripts = new ProjectScripts(projectPath, runner);
  return scripts.suitesUnder(roots.map((root) => `res://${root}`)).length > 0;
}

interface TestStep {
  readonly name: string;
  readonly runs: string;
  readonly command: string;
}

function testSteps(projectPath: string): TestStep[] {
  const steps: TestStep[] = [];
  if (gdUnit4Unusable(projectPath) === null && hasSuites(projectPath, 'gdunit4')) {
    steps.push({ name: 'Run the tests', runs: 'gdUnit4', command: 'gdharness test "$PROJECT"' });
  }
  if (testRunnerUnusable(projectPath, 'gut') === null && hasSuites(projectPath, 'gut')) {
    const beside = testRunnerOf(projectPath, undefined) === 'gut' ? '' : ' --gut';
    steps.push({ name: 'Run the GUT tests', runs: 'GUT', command: `gdharness test "$PROJECT"${beside}` });
  }
  return steps;
}

function noTestsNote(projectPath: string): string {
  const roots = `${TEST_DIRECTORIES.join('/ or ')}/`;
  if (testRunnerOf(projectPath, undefined) === 'gut') {
    return `No GUT suite under ${roots}. Once there is one, --overwrite adds a test step.`;
  }
  const unusable = gdUnit4Unusable(projectPath);
  return unusable === null
    ? `No gdUnit4 suite under ${roots}. Once there is one, --overwrite adds a test step.`
    : `${unusable.reason}. With gdUnit4 6.0 or later under addons/gdUnit4, or GUT under addons/gut, and suites under ${roots}, --overwrite adds a test step.`;
}

function workflow(project: string, tag: string, tests: readonly TestStep[]): string {
  const asset = `Godot_v${tag}_linux.x86_64`;
  const quoted = `'${project.replaceAll("'", "''")}'`;
  return `# Written by gdharness ci. It installs the Godot and gdharness versions named here.
name: gdharness

on:
  pull_request:
  push:
    branches: [main, master]
  workflow_dispatch:

permissions:
  contents: read

jobs:
  check:
    runs-on: ubuntu-24.04
    timeout-minutes: 30
    env:
      PROJECT: ${quoted}
    steps:
      - uses: ${CHECKOUT}
        with:
          persist-credentials: false
          lfs: true

      - uses: ${SETUP_NODE}
        with:
          node-version: 24
          package-manager-cache: false

      - name: Install Godot ${tag}
        run: |
          cd "$RUNNER_TEMP"
          url=https://github.com/godotengine/godot/releases/download/${tag}
          curl -fsSL --retry 5 -O "$url/${asset}.zip" -O "$url/SHA512-SUMS.txt"
          grep ' ${asset}.zip$' SHA512-SUMS.txt | sha512sum --check --strict
          unzip -q ${asset}.zip
          echo "GODOT_PATH=$RUNNER_TEMP/${asset}" >> "$GITHUB_ENV"

      - name: Install gdharness
        run: npm install --global gdharness@${getLocalVersion()}

      - name: Import the project
        run: '"$GODOT_PATH" --headless --path "$PROJECT" --import'

      - name: Check the scripts
        run: gdharness check "$PROJECT"
${tests.map((step) => `\n      - name: ${step.name}\n        run: ${step.command}\n`).join('')}`;
}

export function writeWorkflow(projectPath: string, godotVersion: string, overwrite: boolean): string[] {
  const root = repositoryRoot(resolve(projectPath));
  const target = join(root, ...WORKFLOW.split('/'));
  const tag = releaseTag(godotVersion);
  const tests = testSteps(projectPath);
  const project = relative(root, resolve(projectPath)).replaceAll('\\', '/') || '.';
  mkdirSync(dirname(target), { recursive: true });
  try {
    writeFileSync(target, workflow(project, tag, tests), { flag: overwrite ? 'w' : 'wx' });
  } catch (error) {
    if (errorCode(error) !== 'EEXIST') {
      throw error;
    }
    throw new Refusal(`${target} is there already and was left as it is. --overwrite replaces it.`);
  }
  return [
    `wrote ${target}: Godot ${tag}, gdharness ${getLocalVersion()}, a script check${tests.length === 0 ? '' : ` and the ${tests.map((step) => step.runs).join(' and ')} suites`}`,
    ...(tests.length === 0 ? [noTestsNote(projectPath)] : []),
    'Commit it, with every addon the scripts and tests use.',
  ];
}

export async function ci(): Promise<void> {
  const projectPath = projectArgument(1);
  const godot = await engine(projectPath);
  const judged = await new GodotLocator().judge(godot.godotPath);
  if (!judged.ok) {
    throw new Refusal(GodotLocator.refusal(judged).message);
  }
  for (const line of writeWorkflow(projectPath, judged.version, args.includes('--overwrite'))) {
    console.log(line);
  }
}
