#!/usr/bin/env bun
// Records the home page demo: gdharness of the named release plays demo/game while Godot writes
// every frame. Usage: bun scripts/demo/record.ts <work folder> [--probe|--cut]. Needs GODOT_PATH and ffmpeg.

import { cpSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import process from 'node:process';
import { Client } from '@modelcontextprotocol/client';
import { StdioClientTransport } from '@modelcontextprotocol/client/stdio';
import { spawnSyncHidden } from '../../src/spawn.js';
import { type Call, callsIn, cut, dig } from './cut.js';

const RELEASE = 'gdharness@1.4.75';
const BREAK_LINE = 'if lit > needed:';
const FIXED_LINE = 'if lit >= needed:';

const [workArgument, mode] = process.argv.slice(2);
if (workArgument === undefined) {
  console.error('Usage: bun scripts/demo/record.ts <work folder> [--probe|--cut]');
  process.exit(2);
}
const work = resolve(workArgument);
const project = join(work, 'project');
const environment = Object.fromEntries(
  Object.entries(process.env).filter((entry): entry is [string, string] => entry[1] !== undefined),
);

function prepare(): void {
  rmSync(project, { recursive: true, force: true });
  cpSync('demo/game', project, { recursive: true });
  const setup = spawnSyncHidden('bun', ['x', RELEASE, 'setup', project, '--yes', '--no-skill'], {
    stdio: 'inherit',
  });
  if (setup.status !== 0) {
    throw new Error(`${RELEASE} setup failed`);
  }
}

function parsed(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return text;
  }
}

async function ask(client: Client, tool: string, args: Record<string, unknown>): Promise<unknown> {
  const result = await client.callTool({ name: tool, arguments: args }, { timeout: 60_000 });
  const content = result.content as { type: string; text?: string }[];
  return parsed(content.map((part) => part.text ?? '').join(''));
}

async function heldStill(client: Client): Promise<void> {
  for (let attempt = 0; attempt < 40; attempt += 1) {
    const output = await ask(client, 'editor_output', { limit: 1 });
    if (dig(output, 'heldAt')) {
      return;
    }
    await Bun.sleep(500);
  }
  throw new Error('the game never stopped on the breakpoint');
}

async function record(
  client: Client,
  calls: Call[],
  take: number,
): Promise<(tool: string, args: Record<string, unknown>) => Promise<unknown>> {
  const frames = join(work, `take${take}`);
  rmSync(frames, { recursive: true, force: true });
  mkdirSync(frames, { recursive: true });
  const call = async (tool: string, args: Record<string, unknown>): Promise<unknown> => {
    const made: Call = { take, tool, args, answer: null };
    calls.push(made);
    made.answer = await ask(client, tool, args);
    console.log(tool, JSON.stringify(args).slice(0, 200), '->', JSON.stringify(made.answer).slice(0, 700));
    return made.answer;
  };
  await call('editor_run', {
    op: 'start',
    projectPath: project,
    headless: false,
    engineArgs: ['--write-movie', join(frames, 'f.png'), '--fixed-fps', '60'],
    runtimeWaitMs: 60_000,
  });
  await Bun.sleep(2500);
  return call;
}

async function play(call: Awaited<ReturnType<typeof record>>): Promise<void> {
  await call('runtime_inspect', { op: 'rect', nodePath: '%Play' });
  await call('runtime_input', { op: 'click', says: 'Play' });
}

async function savedPlay(call: Awaited<ReturnType<typeof record>>): Promise<void> {
  await call('runtime_input', { op: 'sequence', projectPath: project, file: 'res://gate.play.json' });
}

async function finish(call: Awaited<ReturnType<typeof record>>): Promise<void> {
  await Bun.sleep(2500);
  await call('editor_output', { limit: 500 });
  await call('editor_run', { op: 'stop' });
}

async function broken(client: Client, calls: Call[]): Promise<void> {
  const call = await record(client, calls, 1);
  await play(call);
  await savedPlay(call);
  await call('runtime_inspect', { op: 'rect', nodePath: '%Gate' });
  const line =
    readFileSync(join(project, 'gate.gd'), 'utf8')
      .split('\n')
      .findIndex((text) => text.trim() === BREAK_LINE) + 1;
  await call('debug_breakpoint', { op: 'set', projectPath: project, scriptPath: 'gate.gd', line });
  const key = (keycode: string, pressed: boolean): Record<string, unknown> => ({
    input: 'key',
    keycode,
    pressed,
  });
  const walkingBack = call('runtime_input', {
    op: 'sequence',
    steps: [
      key('Left', true),
      { frames: 30 },
      key('Left', false),
      key('Right', true),
      { frames: 45 },
      key('Right', false),
    ],
  });
  await heldStill(client);
  for (const expression of ['lit > needed', 'lit', 'needed']) {
    await call('debug_state', { op: 'evaluate', expression });
  }
  await call('debug_control', { op: 'continue' });
  await walkingBack;
  await call('debug_breakpoint', { op: 'remove', projectPath: project, scriptPath: 'gate.gd', line });
  await finish(call);
}

async function fixed(client: Client, calls: Call[]): Promise<void> {
  const script = join(project, 'gate.gd');
  writeFileSync(script, readFileSync(script, 'utf8').replace(BREAK_LINE, FIXED_LINE), 'utf8');
  const call = await record(client, calls, 2);
  await play(call);
  await savedPlay(call);
  await finish(call);
}

if (mode === '--cut') {
  cut(work, callsIn(JSON.parse(readFileSync(join(work, 'calls.json'), 'utf8'))));
  process.exit(0);
}
prepare();
const client = new Client({ name: 'record-demo', version: '1.0.0' });
const transport = new StdioClientTransport({
  command: 'bun',
  args: ['x', RELEASE],
  env: environment,
  cwd: project,
});
await client.connect(transport);
const calls: Call[] = [];
try {
  if (mode === '--probe') {
    const call = await record(client, calls, 0);
    await play(call);
    await call('runtime_input', { op: 'key', keycode: 'Right', holdFrames: 60 });
    await finish(call);
  } else {
    await broken(client, calls);
    await fixed(client, calls);
  }
} finally {
  const text = JSON.stringify(calls, null, 2)
    .replaceAll(JSON.stringify(project).slice(1, -1), '<project>')
    .replaceAll(project.replaceAll('\\', '/'), '<project>')
    .replaceAll(JSON.stringify(work).slice(1, -1), '<work>')
    .replaceAll(work.replaceAll('\\', '/'), '<work>');
  writeFileSync(join(work, mode === '--probe' ? 'probe.json' : 'calls.json'), `${text}\n`, 'utf8');
  await client.close();
}
if (mode !== '--probe') {
  cut(work, calls);
}
