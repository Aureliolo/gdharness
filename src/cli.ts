#!/usr/bin/env node

import { fileURLToPath } from 'node:url';
import { PROTECT_FLAG, READ_ONLY_FLAG } from './access.js';
import { args, asksForHelp, checkFlags, projectArgument, UsageError } from './cli/arguments.js';
import { check } from './cli/check.js';
import { ci } from './cli/ci.js';
import { doctorReport } from './cli/doctor.js';
import { engine, said } from './cli/engine.js';
import { printHarnesses, printHelp } from './cli/help.js';
import { hook } from './cli/hook.js';
import { runtime } from './cli/runtime.js';
import { setup } from './cli/setup.js';
import { uninstall } from './cli/uninstall.js';
import { upgrade } from './cli/upgrade.js';
import { editorOpenOptionsOf, holdTheEditors, openTheEditor } from './editor-open.js';
import { sayWaitsTo } from './engine-slots.js';
import { letWindowsReportCrashes } from './error-mode.js';
import { EngineUsageError, Refusal } from './errors.js';
import { runGutCommand } from './gut-command.js';
import { runOperation } from './headless.js';
import { defectReport } from './issues.js';
import { lspOptionsOf, runLspBridge } from './lsp-bridge.js';
import { runMergeDriver } from './merge-driver.js';
import { nearest } from './nearest.js';
import { playTestOptionsOf, runPlayTests } from './playtest-run.js';
import { ownLine } from './server-version.js';
import { shippedListedRunner, testRunnerOf } from './setup.js';
import { runSpreadCommand, spreadOptionsOf } from './spread-run.js';
import { testOptionsOf } from './suite-options.js';
import { wholeTreeSaid } from './suite-passes.js';
import { writeRefusedResult } from './suite-report.js';
import { runTestCommand } from './suite-run.js';
import { TOOLS_FLAG } from './tool-listing.js';
import { getLocalVersion } from './version.js';
import { prepareWholeExits } from './whole-exit.js';

const command = args[0];

const COMMANDS = [
  'setup',
  'upgrade',
  'uninstall',
  'harnesses',
  'hook',
  'check',
  'ci',
  'doctor',
  'runtime',
  'classes',
  'test',
  'playtest',
  'lsp',
  'editor',
  'version',
  'help',
] as const;

export async function test(): Promise<void> {
  const rest = args.slice(1);
  if (rest.includes('--runner')) {
    console.log(shippedListedRunner());
    return;
  }
  const options = testOptionsOf(rest, process.cwd());
  const gut = rest.includes('--gut') || testRunnerOf(options.projectPath, undefined) === 'gut';
  if (options.wholeTree && !gut) {
    for (const line of wholeTreeSaid(options)) {
      console.log(line);
    }
    return;
  }
  const startedAt = Date.now();
  try {
    const godotPath = (await engine(options.projectPath, options.godotPath ?? undefined)).godotPath;
    process.exitCode = gut
      ? await runGutCommand(options, rest, godotPath)
      : await runTestCommand(options, godotPath);
  } catch (error) {
    writeRefusedResult(options, startedAt, error);
    throw error;
  }
}

async function playtest(): Promise<void> {
  const options = playTestOptionsOf(args.slice(1), process.cwd());
  const godotPath = (await engine(options.projectPath, options.godotPath ?? undefined)).godotPath;
  process.exitCode = await runPlayTests(options, godotPath);
}

export async function spread(): Promise<void> {
  const options = spreadOptionsOf(args.slice(1), process.cwd());
  const godotPath = (await engine(options.projectPath, options.godotPath ?? undefined)).godotPath;
  process.exitCode = await runSpreadCommand(options, godotPath);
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

export async function classes(): Promise<void> {
  const projectPath = projectArgument(1);
  const godot = await engine(projectPath);
  const outcome = await runOperation(godot, 'refresh_class_cache', {}, projectPath);
  said(outcome, 'rebuilding the class list');
  if (outcome.ok) {
    console.log(JSON.stringify(outcome.payload, null, 2));
  }
}

async function ranOwnOptionsCommand(): Promise<boolean> {
  if (command === 'merge-driver') {
    process.exitCode = runMergeDriver(args.slice(1));
    return true;
  }
  if (command !== undefined && asksForHelp()) {
    printHelp();
    return true;
  }
  if (command === 'test') {
    await test();
    return true;
  }
  if (command === 'playtest') {
    await playtest();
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
  if (command === 'hook') {
    await hook();
    return true;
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
  const serverFlags = [TOOLS_FLAG, READ_ONLY_FLAG, PROTECT_FLAG];
  if (command === undefined || serverFlags.includes(command.split('=', 1)[0] ?? '')) {
    const { runGodotServer } = await import('./server.js');
    await runGodotServer();
    return;
  }
  if (await ranOwnOptionsCommand()) {
    return;
  }
  checkFlags();
  switch (command) {
    case 'setup':
      await setup();
      return;
    case 'doctor':
      doctorReport(projectArgument(1), { namesConfigs: true });
      return;
    case 'check':
      await check();
      return;
    case 'ci':
      await ci();
      return;
    case 'runtime':
      await runtime();
      return;
    case 'classes':
      await classes();
      return;
    case 'upgrade':
      await upgrade();
      return;
    case 'uninstall':
      await uninstall();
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
