import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import process from 'node:process';
import { setTimeout as delay } from 'node:timers/promises';
import { type ChildProcess, spawnHidden } from '../../../src/spawn.js';
import { endEnginesUnder } from '../engines.js';
import { asArray, get } from '../json.js';
import { type JsonRpcMessage, parseTextContent, textOf } from '../json-rpc.js';
import { reservePort, ServerProcess } from '../server.js';
import { sweep } from '../sweep.js';
import { NO_STACKS, sampleThread } from '../thread-samples.js';
import { noStall, stall } from './hook.js';
import { createProject } from './project.js';

export const CONNECT_TIMEOUT_MS = 120_000;
export const TOOL_TIMEOUT_MS = 120_000;
export const GAME_STOP_TIMEOUT_MS = 90_000;
const RUNTIME_BOOT_MS = 30_000;
export const SERVER_ACCOUNT_CHARS = 8_000;

export function accountOf(server: ServerProcess): string {
  return server.stderr.slice(-SERVER_ACCOUNT_CHARS).trim();
}

export interface Editor {
  call: (name: string, args: Record<string, unknown>) => Promise<unknown>;
  refusal: (name: string, args: Record<string, unknown>) => Promise<string>;
  attempt: (
    name: string,
    args: Record<string, unknown>,
  ) => Promise<{ ok: boolean; text: string; answer: unknown }>;
  play: (args?: Record<string, unknown>) => Promise<unknown>;
  project: string;
  printed: () => string;
  godotPath: string;
  lspPort: number;
  dapPort: number;
  server: ServerProcess;
  serverEnv: Record<string, string>;
}

export async function exited(child: ChildProcess): Promise<void> {
  if (child.exitCode !== null || child.signalCode !== null) {
    return;
  }
  await new Promise<void>((resolve) => {
    child.once('exit', () => {
      resolve();
    });
    setTimeout(resolve, 10_000);
  });
}

// Windows refuses to unlink a directory a process still has open, and the played game closes in
// its own time.
async function removeWhenFree(directory: string): Promise<string | null> {
  for (let attempt = 0; attempt < 40; attempt += 1) {
    try {
      sweep(directory);
      return null;
    } catch (error) {
      await delay(250);
      if (attempt === 39) {
        return `${directory} is still held: ${error instanceof Error ? error.message : String(error)}`;
      }
    }
  }
  return null;
}

export async function withEditor(godotPath: string, body: (editor: Editor) => Promise<void>): Promise<void> {
  const project = createProject();
  const home = join(project, 'home');
  mkdirSync(home);
  writeFileSync(join(home, '.gdignore'), '');

  const bridgePort = await reservePort();
  const lspPort = await reservePort();
  const dapPort = await reservePort();

  const own = {
    APPDATA: home,
    LOCALAPPDATA: home,
    XDG_CONFIG_HOME: home,
    XDG_DATA_HOME: home,
    XDG_CACHE_HOME: home,
    // Named here so the server and the game agree on the directory, which Windows can spell two ways.
    GDHARNESS_RUNTIME_DIR: join(home, 'runtime'),
  };

  const serverEnv: Record<string, string> = {
    ...own,
    GDHARNESS_BRIDGE_PORT: String(bridgePort),
    GDHARNESS_LSP_PORT: String(lspPort),
    GDHARNESS_DAP_PORT: String(dapPort),
    GODOT_PATH: godotPath,
    GDHARNESS_DEBUG: '1',
  };
  const server = new ServerProcess({ env: serverEnv });

  const invoke = async (name: string, args: Record<string, unknown>) => {
    const response = await server
      .request('tools/call', { name, arguments: args }, TOOL_TIMEOUT_MS)
      .catch(async (error: unknown) => {
        await stall.note();
        throw error;
      });
    if (
      get(response, 'result', 'isError') === true &&
      (textOf(response) ?? '').includes('did not answer within')
    ) {
      await stall.note();
    }
    return response;
  };

  const call = async (name: string, args: Record<string, unknown>): Promise<unknown> => {
    const response = await invoke(name, args);
    assert.notEqual(get(response, 'result', 'isError'), true, `${name} was refused: ${textOf(response)}`);
    const payload = parseTextContent(response);
    assert.notEqual(payload, null, `${name} answered with no content: ${textOf(response)}`);
    return payload;
  };

  const refusal = async (name: string, args: Record<string, unknown>): Promise<string> => {
    const response = await invoke(name, args);
    assert.equal(get(response, 'result', 'isError'), true, `${name} should have been refused`);
    return textOf(response) ?? '';
  };

  const attempt = async (name: string, args: Record<string, unknown>) => {
    const response = await invoke(name, args);
    const failed = get(response, 'error');
    assert.equal(
      failed,
      undefined,
      `${name} failed in the protocol rather than answering: ${JSON.stringify(failed)}`,
    );
    return {
      ok: get(response, 'result', 'isError') !== true,
      text: textOf(response) ?? '',
      answer: parseTextContent(response),
    };
  };

  const play = async (args: Record<string, unknown> = {}): Promise<unknown> => {
    const run = await call('editor_run', { projectPath: project, runtimeWaitMs: RUNTIME_BOOT_MS, ...args });
    if (get(run, 'runtime', 'listening') !== true) {
      const said = (await attempt('editor_output', {})).text;
      const what =
        get(run, 'runtime', 'mayYetAnnounce') === true
          ? 'had still not announced itself'
          : 'is not coming up at all';
      assert.fail(`the game ${what}: ${JSON.stringify(run)}\n${said}`);
    }
    return run;
  };

  const editor: ChildProcess = spawnHidden(
    godotPath,
    [
      '--editor',
      ...(process.env['GDHARNESS_WINDOWED_EDITOR'] === '1' ? [] : ['--headless']),
      '--path',
      project,
      '--lsp-port',
      String(lspPort),
      '--dap-port',
      String(dapPort),
      'res://main.tscn',
    ],
    {
      env: {
        ...process.env,
        GDHARNESS_BRIDGE_PORT: String(bridgePort),
        GDHARNESS_LSP_PORT: String(lspPort),
        GDHARNESS_DAP_PORT: String(dapPort),
        ...own,
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    },
  );

  const engineOutput: string[] = [];
  editor.stdout?.on('data', (chunk: Buffer) => engineOutput.push(chunk.toString()));
  editor.stderr?.on('data', (chunk: Buffer) => engineOutput.push(chunk.toString()));
  const thread = sampleThread(editor.pid);
  let atStall: string | null = null;
  stall.note = async () => {
    atStall ??= await thread.account();
  };

  try {
    await server.initialize('editor-fixture');

    await timedCase('the editor start', async () => {
      await waitForTheBridge({ editor, engineOutput, invoke });
    });

    const printed = (): string => engineOutput.join('');
    await body({
      call,
      refusal,
      attempt,
      play,
      project,
      printed,
      godotPath,
      lspPort,
      dapPort,
      server,
      serverEnv,
    });
    if (process.platform === 'linux' || process.platform === 'win32') {
      const account = await thread.account();
      assert.ok(
        account !== '' && !account.startsWith(NO_STACKS),
        `the editor's main thread was sampled: ${account}`,
      );
    }
  } catch (error) {
    throw await editorFailure(error, { editor, engineOutput, thread, server, atStall });
  } finally {
    stall.note = noStall;
    await thread.stop();
    await invoke('editor_run', { op: 'stop' }).catch(() => undefined);

    editor.kill();
    await exited(editor);
    await server.stop();

    for (const { pid } of await endEnginesUnder(project)) {
      console.log(`ended engine ${pid}, which was still holding the fixture project`);
    }
    const held = await removeWhenFree(project);
    if (held !== null) {
      console.warn(held);
    }
  }
}

async function waitForTheBridge(running: {
  editor: ChildProcess;
  engineOutput: string[];
  invoke: (name: string, args: Record<string, unknown>) => Promise<JsonRpcMessage>;
}): Promise<void> {
  const { editor, engineOutput, invoke } = running;
  const deadline = Date.now() + CONNECT_TIMEOUT_MS;
  let connected = false;
  while (!connected && Date.now() < deadline) {
    if (editor.exitCode !== null) {
      throw new Error(`the editor exited with ${editor.exitCode}:\n${engineOutput.join('')}`);
    }
    connected = get(parseTextContent(await invoke('editor_status', {})), 'editor', 'connected') === true;
    if (!connected) await delay(250);
  }
  assert.ok(connected, `the editor never reached the bridge:\n${engineOutput.join('')}`);
}

async function editorFailure(
  failure: unknown,
  running: {
    editor: ChildProcess;
    engineOutput: string[];
    thread: ReturnType<typeof sampleThread>;
    server: ServerProcess;
    atStall: string | null;
  },
): Promise<Error> {
  const { editor, engineOutput, thread, server, atStall } = running;
  const said = engineOutput.join('').trim();
  const state =
    editor.exitCode === null && editor.signalCode === null
      ? 'still running'
      : `gone (exit ${editor.exitCode ?? 'none'}, signal ${editor.signalCode ?? 'none'})`;
  const sampled = await thread.account();
  const stalled =
    atStall === null || atStall === ''
      ? ''
      : `\n\nThe editor's main thread up to when it first did not answer:\n${atStall}`;
  return new Error(
    `${failure instanceof Error ? failure.stack : String(failure)}\n\nThe editor this started is ${state}. It said:\n${said}\n\nThe server's last ${SERVER_ACCOUNT_CHARS} characters:\n${accountOf(server)}${stalled}${sampled === '' ? '' : `\n\nThe editor's main thread, sampled every quarter second:\n${sampled}`}`,
    { cause: failure },
  );
}

export async function stackWithin(
  attempt: Editor['attempt'],
  what: string,
  reached: (frames: unknown[]) => boolean,
): Promise<unknown[]> {
  const deadline = Date.now() + GAME_STOP_TIMEOUT_MS;
  let frames: unknown[] = [];
  let said = '';
  while (!reached(frames) && Date.now() < deadline) {
    const stack = await attempt('debug_state', { op: 'stack' });
    said = stack.text;
    frames = stack.ok ? asArray(stack.answer, 'stackFrames') : [];
    if (!reached(frames)) await delay(500);
  }
  assert.ok(reached(frames), `${what}, and the adapter answered with: ${said}`);
  return frames;
}

export async function timedCase(name: string, run: () => Promise<void>): Promise<void> {
  const began = performance.now();
  await run();
  console.log(`${name} took ${((performance.now() - began) / 1000).toFixed(1)}s`);
}
