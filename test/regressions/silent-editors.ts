import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, realpathSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { WebSocket } from 'ws';
import { alive } from '../../src/alive.js';
import type { ChildProcess } from '../../src/spawn.js';
import { spawnHidden } from '../../src/spawn.js';
import { bridgeKeyHeaders } from '../support/bridge-key.js';
import { greeting } from '../support/greeting.js';
import { asArray, get, text } from '../support/json.js';
import type { JsonRpcMessage } from '../support/json-rpc.js';
import { parseTextContent, textOf } from '../support/json-rpc.js';
import { standInEngine } from '../support/regression/playing-editor.js';
import { delay } from '../support/regression/waiting.js';
import { reservePort, ServerProcess } from '../support/server.js';
import { sweep } from '../support/sweep.js';

export async function testAnEditorThisServerStartsIsSilentUnlessAsked(): Promise<void> {
  const visibleHere =
    process.platform !== 'win32' ||
    process.env['CI'] !== undefined ||
    process.env['GDHARNESS_ALLOW_WINDOWS'] !== undefined;
  if (!visibleHere) {
    console.log(
      'visible editor silence cases skipped: on Windows the stand-in would open on the desktop in use; GDHARNESS_ALLOW_WINDOWS runs them here',
    );
  }
  const hiddenSilent = false;
  const cases: readonly SilenceCase[] = [
    { how: 'opened visible', act: 'open', args: {}, silent: true, visible: true },
    { how: 'opened visible with sound', act: 'open', args: { silent: false }, silent: false, visible: true },
    { how: 'opened hidden', act: 'open', args: { hidden: true }, silent: hiddenSilent, visible: false },
    {
      how: 'opened hidden with sound',
      act: 'open',
      args: { hidden: true, silent: false },
      silent: hiddenSilent,
      visible: false,
      refused: true,
    },
    {
      how: 'started again hidden with sound',
      act: 'restart',
      was: [],
      args: { hidden: true, silent: false },
      silent: hiddenSilent,
      visible: false,
      refused: true,
    },
    {
      how: 'started again as it was, hidden, with sound',
      act: 'restart',
      was: ['--headless'],
      args: { silent: false },
      silent: hiddenSilent,
      visible: false,
      refused: true,
    },
    {
      how: 'started again hidden',
      act: 'restart',
      was: ['--audio-driver', 'Dummy'],
      args: { hidden: true },
      silent: hiddenSilent,
      visible: false,
    },
    {
      how: 'started again as it was, hidden',
      act: 'restart',
      was: ['--headless'],
      args: {},
      silent: hiddenSilent,
      visible: false,
    },
    {
      how: 'started again as it was, hidden on its own desktop',
      act: 'restart',
      was: ['--audio-driver', 'Dummy', '--', '--gdharness-hidden'],
      args: {},
      silent: process.platform === 'win32',
      visible: false,
      drawn: true,
    },
    {
      how: 'started again',
      act: 'restart',
      was: ['--audio-driver', 'Dummy'],
      args: {},
      silent: true,
      visible: true,
    },
    {
      how: 'started again as it was, with sound',
      act: 'restart',
      was: [],
      args: {},
      silent: false,
      visible: true,
    },
    {
      how: 'started again with sound',
      act: 'restart',
      was: ['--audio-driver', 'Dummy'],
      args: { silent: false },
      silent: false,
      visible: true,
    },
    {
      how: 'started again visible',
      act: 'restart',
      was: ['--headless'],
      args: { hidden: false },
      silent: true,
      visible: true,
    },
    { how: 'started again unread', act: 'restart', was: null, args: {}, silent: false, visible: false },
    {
      how: 'started again hidden and silent, held by a process',
      act: 'restart',
      was: ['--headless', '--', '--gdharness-until=4242'],
      args: { hidden: true, silent: true },
      silent: hiddenSilent,
      visible: false,
      until: 4242,
    },
  ];
  let ran = 0;
  for (const one of cases) {
    if (one.visible && !visibleHere) {
      continue;
    }
    await runASilenceCase(one);
    ran += 1;
  }
  assert.ok(ran > 0, 'at least the hidden open ran');
}

interface SilenceCase {
  how: string;
  act: 'open' | 'restart';
  was?: readonly string[] | null;
  args: Record<string, boolean>;
  silent: boolean;
  visible: boolean;
  refused?: boolean;
  until?: number;
  drawn?: boolean;
}

interface SilenceRun {
  readonly one: SilenceCase;
  readonly project: string;
  readonly port: number;
  readonly server: ServerProcess;
  readonly holder: ChildProcess | null;
  readonly sockets: WebSocket[];
  quitAsked: boolean;
}

async function runASilenceCase(one: SilenceCase): Promise<void> {
  const project = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-silent-editor-'));
  writeFileSync(
    join(project, 'project.godot'),
    'config_version=5\n\n[application]\nconfig/name="Silent"\n\n[editor_plugins]\nenabled=PackedStringArray("res://addons/gdharness_editor/plugin.cfg")\n',
  );
  mkdirSync(join(project, 'addons', 'gdharness_editor'), { recursive: true });
  const port = await reservePort();
  const server = new ServerProcess({
    env: {
      GDHARNESS_PROJECT: project,
      GDHARNESS_BRIDGE_PORT: String(port),
      GODOT_PATH: standInEngine(),
      GDHARNESS_EDITOR_RESTART_TIMEOUT_MS: '20000',
    },
  });
  const holder = spawnTheEditorBeingRestarted(one, project);
  if (one.was === null && holder !== null && holder.exitCode === null) {
    await new Promise((settle) => {
      holder.once('exit', settle);
    });
  }
  const run: SilenceRun = { one, project, port, server, holder, sockets: [], quitAsked: false };
  try {
    await server.initialize('regression-test');
    const answer = one.act === 'open' ? await openASilentEditor(run) : await restartASilentEditor(run);
    if (answer !== null) {
      assertWhatASilentEditorWasStartedWith(one, answer);
    }
  } finally {
    for (const socket of run.sockets) {
      socket.terminate();
    }
    if (holder?.pid !== undefined && alive(holder.pid)) {
      holder.kill();
    }
    await server.stop();
    sweep(project);
  }
}

function spawnTheEditorBeingRestarted(one: SilenceCase, project: string): ChildProcess | null {
  if (one.act !== 'restart') return null;
  return spawnHidden(
    process.execPath,
    [
      '-e',
      one.was === null ? 'process.exit(0)' : 'setTimeout(() => {}, 120000)',
      '--',
      '-e',
      ...(one.was ?? []),
      '--path',
      project,
    ],
    { detached: true, stdio: 'ignore' },
  );
}

function assertRefusedForSound(one: SilenceCase, reply: JsonRpcMessage): void {
  const said = textOf(reply) ?? '';
  assert.equal(get(reply, 'result', 'isError'), true, `${one.how}: refused: ${said}`);
  assert.match(
    said,
    /^A hidden editor plays no sound, so silent: false is refused with it\..*Pass hidden: false to hear the editor, or leave silent out/s,
    `${one.how}: saying what to pass: ${said}`,
  );
}

async function openASilentEditor({ one, project, server }: SilenceRun): Promise<unknown> {
  const reply = await server.request('tools/call', {
    name: 'editor_launch',
    arguments: { op: 'open', projectPath: project, ...one.args },
  });
  if (one.refused === true) {
    assertRefusedForSound(one, reply);
    const status = parseTextContent(
      await server.request('tools/call', { name: 'editor_status', arguments: {} }),
    );
    assert.equal(
      get(status, 'editor', 'awaitingLaunchedEditor'),
      undefined,
      `${one.how}: and nothing was started: ${JSON.stringify(status)}`,
    );
    return null;
  }
  const answer = parseTextContent(reply);
  assert.equal(get(answer, 'launched'), true, `${one.how}: ${JSON.stringify(answer)}`);
  return answer;
}

async function connectToTheBridgeOf(run: SilenceRun): Promise<WebSocket> {
  const socket = new WebSocket(`ws://127.0.0.1:${run.port}/godot`, bridgeKeyHeaders(run.project, run.port));
  run.sockets.push(socket);
  await new Promise<void>((settle, reject) => {
    socket.once('open', () => {
      settle();
    });
    socket.once('error', reject);
  });
  return socket;
}

async function greetAsTheEditorBeingRestarted(run: SilenceRun): Promise<void> {
  const { one, project, server, holder } = run;
  const first = await connectToTheBridgeOf(run);
  first.on('message', (data: Buffer) => {
    const message: unknown = JSON.parse(data.toString('utf8'));
    if (get(message, 'type') === 'tool_invoke' && get(message, 'tool') === 'quit_editor') {
      run.quitAsked = true;
      first.send(
        JSON.stringify({
          type: 'tool_result',
          id: get(message, 'id'),
          success: true,
          result: { ok: true, quitting: true, saved: ['res://world.tscn'] },
        }),
      );
      holder?.kill();
      first.close();
      void delay(1000).then(async () => {
        const again = await connectToTheBridgeOf(run);
        again.send(JSON.stringify(greeting(project, { editor_pid: process.pid, opened_by_a_server: true })));
      });
    }
  });
  first.send(JSON.stringify(greeting(project, { editor_pid: holder?.pid, opened_by_a_server: true })));
  let greeted = false;
  for (let waited = 0; waited < 10_000 && !greeted; waited += 100) {
    const status = parseTextContent(
      await server.request('tools/call', { name: 'editor_status', arguments: {} }),
    );
    greeted = get(status, 'editor', 'openedByAServer') === true;
    if (!greeted) {
      await delay(100);
    }
  }
  assert.ok(greeted, `${one.how}: the editor being restarted greets as one a server opened`);
}

async function restartASilentEditor(run: SilenceRun): Promise<unknown> {
  const { one, server, holder } = run;
  await greetAsTheEditorBeingRestarted(run);
  const reply = await server.request(
    'tools/call',
    { name: 'editor_launch', arguments: { op: 'restart', ...one.args } },
    60_000,
  );
  if (one.refused === true) {
    assertRefusedForSound(one, reply);
    assert.equal(run.quitAsked, false, `${one.how}: and the editor was not asked to go`);
    return null;
  }
  if (one.was === null) {
    const said = textOf(reply) ?? '';
    assert.equal(get(reply, 'result', 'isError'), true, `${one.how}: refused: ${said}`);
    assert.match(
      said,
      new RegExp(
        `How the editor \\(pid ${holder?.pid}\\) was started could not be read .*Pass hidden: true`,
        's',
      ),
      `${one.how}: naming the editor and what to pass: ${said}`,
    );
    assert.equal(run.quitAsked, false, `${one.how}: and the editor was not asked to go`);
    return null;
  }
  const answer = parseTextContent(reply);
  assert.equal(get(answer, 'restarted'), true, `${one.how}: ${JSON.stringify(answer)}`);
  assert.equal(get(answer, 'hidden'), !one.visible, `${one.how}: saying which way it came back`);
  assert.deepEqual(
    get(answer, 'savedScenes'),
    ['res://world.tscn'],
    `${one.how}: with what it saved: ${JSON.stringify(answer)}`,
  );
  return answer;
}

function assertWhatASilentEditorWasStartedWith(one: SilenceCase, answer: unknown): void {
  const headless = !one.visible && !(one.drawn === true && process.platform === 'win32');
  const silence = (argv: readonly string[]): boolean => {
    const at = argv.indexOf('--audio-driver');
    return at >= 0 && argv[at + 1] === 'Dummy';
  };
  const argv = asArray(get(answer, 'arguments'), `${one.how}: the answer's arguments`).map(text);
  assert.ok(
    argv.includes('--path'),
    `${one.how}: the answer carries what it was started with: ${JSON.stringify(answer)}`,
  );
  assert.equal(silence(argv), one.silent, `${one.how}: silent ${String(one.silent)}: ${argv.join(' ')}`);
  assert.equal(
    argv.includes('--headless'),
    headless,
    `${one.how}: headless ${String(headless)}: ${argv.join(' ')}`,
  );
  assert.equal(
    argv.includes('--gdharness-hidden'),
    !one.visible && !headless,
    `${one.how}: on a desktop of its own ${String(!one.visible && !headless)}: ${argv.join(' ')}`,
  );
  assert.equal(
    argv.includes(`--gdharness-until=${String(one.until ?? 4242)}`),
    one.until !== undefined,
    `${one.how}: held by ${String(one.until ?? 'nothing')}: ${argv.join(' ')}`,
  );
}
