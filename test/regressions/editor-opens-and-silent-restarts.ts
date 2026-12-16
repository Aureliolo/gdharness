import assert from 'node:assert/strict';
import {
  cpSync,
  existsSync,
  linkSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { createConnection } from 'node:net';
import { tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { WebSocket } from 'ws';
import { alive } from '../../src/alive.js';
import { announceBridge, announcementPath, readAnnouncement } from '../../src/bridge-announce.js';
import { editorLogPath } from '../../src/editor-log.js';
import { editorQuitRequestPath, inTurnToOpen } from '../../src/editor-open.js';
import { errorMessage } from '../../src/errors.js';
import { createBridge } from '../../src/godot-bridge.js';
import { runImport } from '../../src/headless.js';
import { processTree } from '../../src/process-children.js';
import { projectInAnotherWorktree } from '../../src/repository.js';
import { noteRestartBegun, restartNotePath, restartOwed } from '../../src/restart-note.js';
import { SERVER_VERSION } from '../../src/server-version.js';
import { installAddons } from '../../src/setup.js';
import type { ChildProcess } from '../../src/spawn.js';
import { spawnHidden, spawnSyncHidden } from '../../src/spawn.js';
import { FAILED_TOP_UP } from '../support/failed-top-up.js';
import { greeting } from '../support/greeting.js';
import { asArray, asNumber, asString, get, text } from '../support/json.js';
import type { JsonRpcMessage } from '../support/json-rpc.js';
import { isRecord, parseTextContent, textOf } from '../support/json-rpc.js';
import {
  connectFake,
  FakeSocket,
  greetAsAStandInEditor,
  saysHello,
} from '../support/regression/fake-editor.js';
import { killTheTree } from '../support/regression/other-project-editor.js';
import { standInEngine } from '../support/regression/playing-editor.js';
import { resolveGodotPath } from '../support/regression/scene-projects.js';
import { delay } from '../support/regression/waiting.js';
import { PORT_BAND, reservePort, ServerProcess } from '../support/server.js';
import { sweep } from '../support/sweep.js';

/**
 * How long a superseded server is given to notice and go.
 *
 * Its own figure because it covers a wait this server chooses rather than a shutdown: it asks
 * whether it has been replaced on a timer, so the answer cannot arrive before that comes round.
 */
const SUPERSEDED_LIMIT_MS = 30_000;

/** A project with the editor addon enabled, a stand-in engine in it and a script that holds a pid. */
function aProjectToOpen(prefix: string): { project: string; engine: string; hold: string } {
  const project = mkdtempSync(join(realpathSync(tmpdir()), prefix));
  writeFileSync(
    join(project, 'project.godot'),
    'config_version=5\n\n[application]\nconfig/name="Opened"\n\n[editor_plugins]\nenabled=PackedStringArray("res://addons/gdharness_editor/plugin.cfg")\n',
  );
  mkdirSync(join(project, 'addons', 'gdharness_editor'), { recursive: true });
  const engine = join(project, `godot-standin${process.platform === 'win32' ? '.exe' : ''}`);
  try {
    linkSync(standInEngine(), engine);
  } catch {
    cpSync(standInEngine(), engine);
  }
  const hold = join(project, 'hold.js');
  writeFileSync(hold, 'setTimeout(() => {}, 120000);\n');
  return { project, engine, hold };
}

/** `gdharness editor` with [param args], its output and its exit code once it ends. */
function editorCommand(
  args: readonly string[],
  env: NodeJS.ProcessEnv,
): { child: ChildProcess; ended: Promise<{ code: number | null; said: string }> } {
  const child = spawnHidden(process.execPath, [join(process.cwd(), 'build', 'cli.js'), 'editor', ...args], {
    env,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  const said: string[] = [];
  child.stdout.on('data', (chunk: Buffer) => said.push(String(chunk)));
  child.stderr.on('data', (chunk: Buffer) => said.push(String(chunk)));
  const ended = new Promise<{ code: number | null; said: string }>((settle) => {
    child.once('exit', (code) => {
      settle({ code, said: said.join('') });
    });
  });
  return { child, ended };
}

/**
 * Two opens of one project's editor at once make one editor. Each takes the project's turn and
 * looks for a running editor inside it. The turn is held while a stand-in editor starts.
 */
export async function testOpensOfOneEditorTakeTurns(): Promise<void> {
  const { project, engine, hold } = aProjectToOpen('gdharness-open-turn-');
  const env = { ...process.env, GODOT_PATH: engine };
  const port = await reservePort();
  const server = new ServerProcess({
    env: { GDHARNESS_PROJECT: project, GDHARNESS_BRIDGE_PORT: String(port), GODOT_PATH: engine },
  });
  const started: ChildProcess[] = [];
  const anEditor = (): number => {
    const child = spawnHidden(engine, [hold, '--path', project, '--editor'], {
      detached: true,
      stdio: 'ignore',
    });
    started.push(child);
    assert.ok(child.pid !== undefined, 'the stand-in editor starts');
    return child.pid;
  };
  const endTheEditors = async (): Promise<void> => {
    for (const child of started.splice(0)) {
      child.kill();
      for (let waited = 0; waited < 10_000 && child.pid !== undefined && alive(child.pid); waited += 100) {
        await delay(100);
      }
    }
  };
  let sessionPid = 0;
  try {
    await server.initialize('regression-test');

    const command = editorCommand(['open', project], env);
    let first = 0;
    await inTurnToOpen(project, async () => {
      await delay(2000);
      assert.equal(command.child.exitCode, null, 'the command waits while another open holds the turn');
      first = anEditor();
    });
    const waited = await command.ended;
    assert.equal(waited.code, 0, waited.said);
    assert.match(
      waited.said,
      new RegExp(`already running as pid ${String(first)}\\. Nothing was opened\\.`),
      `the command finds the editor the open before it started: ${waited.said}`,
    );

    await endTheEditors();
    let second = 0;
    const asked = await inTurnToOpen(project, async () => {
      const call = server.request('tools/call', {
        name: 'editor_launch',
        arguments: { projectPath: project, op: 'open' },
      });
      await delay(2000);
      second = anEditor();
      return { call };
    });
    const refused = textOf(await asked.call) ?? '';
    assert.match(
      refused,
      new RegExp(`An editor of this project is already running \\(pid ${String(second)}, `),
      `editor_launch open finds the editor the open before it started: ${refused}`,
    );

    // With nothing running, the command opens one, and one held by a process starts its holder.
    await endTheEditors();
    const session = spawnHidden(process.execPath, [hold], { detached: true, stdio: 'ignore' });
    sessionPid = session.pid ?? 0;
    const opened = await editorCommand(['open', project, '--until', String(sessionPid)], env).ended;
    assert.equal(opened.code, 0, opened.said);
    assert.match(
      opened.said,
      new RegExp(
        `^Opened the editor of .+ as pid \\d+\\. It saves and quits once pid ${String(sessionPid)} has gone\\.`,
      ),
      opened.said,
    );
    const holders = async (): Promise<number[]> => {
      const tree = await processTree();
      return [...(tree ?? [])]
        .filter(
          ([, listed]) =>
            listed.command.includes(' editor hold ') && listed.command.includes(` ${String(sessionPid)} `),
        )
        .map(([pid]) => pid);
    };
    assert.equal((await holders()).length, 1, 'one holder waits on the session');
    session.kill();
    let left = await holders();
    for (let looked = 0; looked < 15_000 && left.length > 0; looked += 250) {
      await delay(250);
      left = await holders();
    }
    assert.deepEqual(left, [], 'and ends once the session has, with no editor of it left to ask');
  } finally {
    await endTheEditors();
    if (sessionPid !== 0 && alive(sessionPid)) {
      process.kill(sessionPid);
    }
    await server.stop();
    sweep(project);
  }
}

/**
 * The holder of a session's editor asks it to save and quit once the session has gone, and only
 * then. It asks no editor another process holds, and takes its request away once the editor has
 * gone, so a later process given that pid is not asked.
 */
export async function testAHolderAsksOnlyTheEditorsItHolds(): Promise<void> {
  const { project, engine, hold } = aProjectToOpen('gdharness-editor-hold-');
  const children: ChildProcess[] = [];
  const started = (command: string, args: readonly string[]): number => {
    const child = spawnHidden(command, [...args], { detached: true, stdio: 'ignore' });
    children.push(child);
    assert.ok(child.pid !== undefined, `${command} starts`);
    return child.pid;
  };
  try {
    const session = started(process.execPath, [hold]);
    const another = started(process.execPath, [hold]);
    const editorOf = (pid: number): number =>
      started(engine, [hold, '--path', project, '--editor', '--', `--gdharness-until=${String(pid)}`]);
    const held = editorOf(session);
    const elsewhere = editorOf(another);
    const holder = editorCommand(['hold', project, String(session), '0'], process.env);
    const said: string[] = [];
    holder.child.stdout?.on('data', (chunk: Buffer) => said.push(String(chunk)));
    for (let waited = 0; waited < 20_000 && !said.join('').includes('Holding the editors'); waited += 100) {
      await delay(100);
    }
    assert.match(
      said.join(''),
      /^Holding the editors of .+ until pid \d+ has gone\.$/m,
      'the holder sees the session running',
    );
    // Three looks of its own, each of which would ask if it took the session for gone.
    await delay(3500);
    assert.equal(holder.child.exitCode, null, 'the holder waits while the session runs');
    assert.ok(!existsSync(editorQuitRequestPath(project, held)), 'and asks nothing of its editor');

    process.kill(session);
    for (
      let waited = 0;
      waited < 10_000 && !existsSync(editorQuitRequestPath(project, held));
      waited += 100
    ) {
      await delay(100);
    }
    assert.ok(
      existsSync(editorQuitRequestPath(project, held)),
      "the session's editor is asked once it has gone",
    );
    assert.equal(
      readFileSync(editorQuitRequestPath(project, held), 'utf8'),
      `${String(session)}\n`,
      "once the session has gone, the session's editor is asked to save and quit",
    );
    assert.ok(
      !existsSync(editorQuitRequestPath(project, elsewhere)),
      'an editor another process holds is not asked',
    );

    process.kill(held);
    const ended = await Promise.race([holder.ended, delay(15_000).then(() => null)]);
    assert.equal(ended?.code, 0, `the holder ends once the editor has gone: ${JSON.stringify(ended)}`);
    assert.ok(!existsSync(editorQuitRequestPath(project, held)), 'taking its request away');
  } finally {
    for (const child of children) {
      if (child.pid !== undefined && alive(child.pid)) {
        child.kill();
      }
    }
    sweep(project);
  }
}

/**
 * An editor opened to quit with a process saves and quits on its holder's request, and ignores a
 * request older than its addon, which was written for an earlier process with its pid.
 */
export async function testAHeldEditorQuitsOnARequestNewerThanItself(): Promise<void> {
  const godotPath = resolveGodotPath();
  if (!godotPath) {
    if (process.env['GDHARNESS_REQUIRE_GODOT']) {
      throw new Error('GDHARNESS_REQUIRE_GODOT is set and GODOT_PATH names no existing file.');
    }
    console.log('held editor regression skipped (Godot not found)');
    return;
  }
  const project = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-held-editor-'));
  const home = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-held-editor-home-'));
  writeFileSync(
    join(project, 'project.godot'),
    'config_version=5\n\n[application]\n\nconfig/name="Held"\n\n' +
      '[editor_plugins]\n\nenabled=PackedStringArray("res://addons/gdharness_editor/plugin.cfg")\n',
  );
  installAddons(project);
  const own = { APPDATA: home, LOCALAPPDATA: home, XDG_CONFIG_HOME: home, XDG_DATA_HOME: home };
  let editor: ChildProcess | null = null;
  const printed: string[] = [];
  try {
    const imported = await runImport(godotPath, project);
    assert.ok(imported.ok, `the fixture's first import failed: ${JSON.stringify(imported)}`);
    editor = spawnHidden(
      godotPath,
      ['--editor', '--headless', '--path', project, '--', '--gdharness-until=1'],
      {
        env: { ...process.env, ...own, GDHARNESS_BRIDGE_PORT: String(await reservePort()) },
        stdio: ['ignore', 'pipe', 'pipe'],
      },
    );
    editor.stdout?.on('data', (chunk: Buffer) => printed.push(String(chunk)));
    editor.stderr?.on('data', (chunk: Buffer) => printed.push(String(chunk)));
    const pid = editor.pid ?? 0;
    const request = editorQuitRequestPath(project, pid);
    mkdirSync(dirname(request), { recursive: true });
    writeFileSync(request, '1\n');
    const anHourAgo = new Date(Date.now() - 3_600_000);
    utimesSync(request, anHourAgo, anHourAgo);
    const record = join(project, '.godot', 'gdharness-editors', `${String(pid)}.json`);
    for (let waited = 0; waited < 120_000 && !existsSync(record) && editor.exitCode === null; waited += 250) {
      await delay(250);
    }
    assert.ok(existsSync(record), `the editor's addon loaded:\n${printed.join('').slice(-3000)}`);
    await delay(3000);
    assert.equal(
      editor.exitCode,
      null,
      `a request older than the addon is not this editor's:\n${printed.join('').slice(-3000)}`,
    );

    writeFileSync(request, '1\n');
    const child = editor;
    const exited = await Promise.race([
      new Promise<boolean>((settle) => {
        child.once('exit', () => {
          settle(true);
        });
      }),
      delay(30_000).then(() => child.exitCode !== null),
    ]);
    assert.ok(
      exited,
      `the editor saves and quits on a request newer than itself:\n${printed.join('').slice(-3000)}`,
    );
  } finally {
    if (editor?.exitCode === null && editor.pid !== undefined) {
      await killTheTree(editor.pid);
    }
    sweep(project);
    rmSync(home, { recursive: true, force: true });
  }
}

/**
 * An editor this server opens makes no sound unless the call asks, and a restart comes back hidden
 * and silent as started. One whose command line cannot be read is refused. A visible stand-in on
 * Windows starts through the helper on the desktop in use, so those cases need windows allowed.
 */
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
  // A hidden editor is headless, with no sound to turn off. Only one that draws, on Windows, is on a
  // desktop of its own and always started silent.
  const hiddenSilent = false;
  // `was` is what the editor being restarted was started with, which a restart reads off its process
  // for whatever the call leaves out. null is a process gone before it is read.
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

/** One case of the silence matrix: what the call asks, what the editor being restarted was started with, and what must come out. */
interface SilenceCase {
  how: string;
  act: 'open' | 'restart';
  was?: readonly string[] | null;
  args: Record<string, boolean>;
  silent: boolean;
  visible: boolean;
  refused?: boolean;
  /** The process the editor quits with, which comes back on the restarted one's command line. */
  until?: number;
  /** A hidden editor that draws, which only Windows gives a renderer. */
  drawn?: boolean;
}

/** What a silence case holds while it runs: its server, the process standing for the editor being restarted, and its sockets. */
interface SilenceRun {
  readonly one: SilenceCase;
  readonly project: string;
  readonly port: number;
  readonly server: ServerProcess;
  readonly holder: ChildProcess | null;
  readonly sockets: WebSocket[];
  quitAsked: boolean;
}

/** Runs one case of the silence matrix against its own project and server. */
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

/**
 * The editor being restarted: a process that holds its pid until it is asked to go, carrying on
 * its command line the arguments an editor would have been started with.
 */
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

/** A hidden editor asked for sound would play none, so the call is refused before anything starts. */
function assertRefusedForSound(one: SilenceCase, reply: JsonRpcMessage): void {
  const said = textOf(reply) ?? '';
  assert.equal(get(reply, 'result', 'isError'), true, `${one.how}: refused: ${said}`);
  assert.match(
    said,
    /^A hidden editor plays no sound, so silent: false is refused with it\..*Pass hidden: false to hear the editor, or leave silent out/s,
    `${one.how}: saying what to pass: ${said}`,
  );
}

/** Opens an editor as the case asks. Answers what the launch said, or null once a refusal has been checked. */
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

/** Dials the server's bridge as an editor would, and keeps the socket for the case to close. */
async function connectToTheBridgeOf(run: SilenceRun): Promise<WebSocket> {
  const socket = new WebSocket(`ws://127.0.0.1:${run.port}/godot`);
  run.sockets.push(socket);
  await new Promise<void>((settle, reject) => {
    socket.once('open', () => {
      settle();
    });
    socket.once('error', reject);
  });
  return socket;
}

/** Connects the editor being restarted, which answers the quit it is asked for and is followed by a successor that dials in. */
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
      // The editor the server starts is a stand-in that never dials in, so this one does, as
      // the restarted editor would.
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

/** Restarts the editor as the case asks. Answers what the restart said, or null once a refusal has been checked. */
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
  // Carried through the quit and the launch: an editor this server opened is started again
  // here, and its answer to the quit is the only account of what it saved.
  assert.deepEqual(
    get(answer, 'savedScenes'),
    ['res://world.tscn'],
    `${one.how}: with what it saved: ${JSON.stringify(answer)}`,
  );
  return answer;
}

/** Holds the arguments an editor was started with against what the case expects of silence, headlessness and a held process. */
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

/**
 * A restart another server began and could not finish is said, and settled by an editor arriving.
 *
 * The quit landed and the launch never ran, so the young successor answered `mayYetConnect: true`
 * from its age. Both readings come from a server of the same age, differing only in the note.
 */
export async function testARestartLeftHalfDoneIsSaid(): Promise<void> {
  const project = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-half-restart-'));
  const port = await reservePort();
  let editor: WebSocket | null = null;
  // The engine is a stand-in that exits at once, so a launch guard that fails to refuse starts
  // nothing that outlives the case.
  const server = new ServerProcess({
    env: { GDHARNESS_PROJECT: project, GDHARNESS_BRIDGE_PORT: String(port), GODOT_PATH: standInEngine() },
  });
  let uninformed: ServerProcess | null = null;
  const settings =
    '; Engine configuration file.\nconfig_version=5\n\n[application]\nconfig/name="HalfRestart"\n';
  const enabled = `${settings}\n[editor_plugins]\nenabled=PackedStringArray("res://addons/gdharness_editor/plugin.cfg")\n`;
  const addon = join(project, 'addons', 'gdharness_editor');
  try {
    // With the addon, because a restart is of an editor that was connected, and a project without
    // it is one no editor can dial in from, which editor_status answers before any restart.
    mkdirSync(addon, { recursive: true });
    writeFileSync(join(project, 'project.godot'), enabled);
    // What the predecessor wrote before asking its editor to quit.
    await noteRestartBegun({
      projectPath: project,
      editorPid: 27040,
      ports: { lsp: 6005, dap: 6006 },
      quitAt: '2026-09-20T19:39:30.000Z',
      byPid: 4242,
    });
    assert.deepEqual(restartOwed(project)?.editorPid, 27040, 'the note reads back');

    await server.initialize('regression-test');
    const status = parseTextContent(
      await server.request('tools/call', { name: 'editor_status', arguments: {} }),
    );
    assert.equal(get(status, 'editor', 'connected'), false, 'nothing is connected');
    assert.equal(
      get(status, 'editor', 'mayYetConnect'),
      false,
      `a server that knows the launch never ran says nothing is coming: ${JSON.stringify(get(status, 'editor'))}`,
    );
    const interrupted = get(status, 'editor', 'restartInterrupted');
    assert.equal(get(interrupted, 'quitEditorPid'), 27040, 'and names the editor that was quit');
    assert.equal(get(interrupted, 'quitAt'), '2026-09-20T19:39:30.000Z', 'and when');
    assert.equal(get(interrupted, 'byServerPid'), 4242, 'and which server began it');
    assert.match(text(get(interrupted, 'note')), /editor_launch open/, 'and what finishes it');

    const editorOf = async (): Promise<unknown> =>
      get(
        parseTextContent(await server.request('tools/call', { name: 'editor_status', arguments: {} })),
        'editor',
      );
    const launch = async (projectPath: string): Promise<string> =>
      textOf(
        await server.request('tools/call', { name: 'editor_launch', arguments: { op: 'open', projectPath } }),
      ) ?? '';
    const begun = async (byPid: number, quitAt: string): Promise<void> => {
      await noteRestartBegun({
        projectPath: project,
        editorPid: 27040,
        ports: { lsp: 6005, dap: 6006 },
        quitAt,
        byPid,
      });
    };

    // A writer that answers is not enough: no restart lasts days, so a pid answering under a note
    // that old is a process that reused the number, and the restart it names is over.
    await begun(process.pid, '2026-09-20T19:39:30.000Z');
    const reused = await editorOf();
    assert.equal(get(reused, 'restartInterrupted', 'byServerPid'), process.pid, JSON.stringify(reused));
    assert.equal(get(reused, 'restartUnderway'), undefined, JSON.stringify(reused));
    assert.equal(get(reused, 'mayYetConnect'), false, JSON.stringify(reused));

    // Nor is a young note: the server that wrote this one has gone, so nothing will launch.
    const ended = spawnSyncHidden(process.execPath, ['-e', ''], { encoding: 'utf8' }).pid;
    assert.ok(ended > 0 && !alive(ended), 'the fixture needs a pid that has gone');
    await begun(ended, new Date().toISOString());
    const orphaned = await editorOf();
    assert.equal(get(orphaned, 'restartInterrupted', 'byServerPid'), ended, JSON.stringify(orphaned));
    assert.equal(get(orphaned, 'restartUnderway'), undefined, JSON.stringify(orphaned));
    assert.equal(get(orphaned, 'mayYetConnect'), false, JSON.stringify(orphaned));

    // Young and its writer here, which is what a status asked in the gap of a restart reads: the
    // editor is coming, from the restart, and another launch would be a second editor beside it.
    await begun(process.pid, new Date().toISOString());
    const coming = await editorOf();
    assert.equal(
      get(coming, 'restartInterrupted'),
      undefined,
      `nothing was interrupted: ${JSON.stringify(coming)}`,
    );
    assert.equal(get(coming, 'mayYetConnect'), true, `an editor is coming: ${JSON.stringify(coming)}`);
    assert.equal(get(coming, 'restartUnderway', 'byServerPid'), process.pid, JSON.stringify(coming));
    assert.match(
      text(get(coming, 'restartUnderway', 'note')),
      /under way.*Wait for it/s,
      JSON.stringify(coming),
    );

    // A launch that could never connect is refused before anything starts, each for its own reason.
    // Each half of the addon check gets the shape only it refuses: enabled with nothing on disk,
    // which is a project whose addons folder was cleaned, then on disk and not enabled.
    rmSync(join(project, 'addons'), { recursive: true });
    assert.match(
      await launch(project),
      /gdharness editor addon is not installed/,
      'enabled and not installed',
    );
    writeFileSync(join(project, 'project.godot'), settings);
    mkdirSync(addon, { recursive: true });
    assert.match(await launch(project), /gdharness editor addon is not enabled/, 'installed and not enabled');
    writeFileSync(join(project, 'project.godot'), enabled);
    assert.match(
      await launch(project),
      /restart of this project's editor is under way/,
      'a restart under way',
    );
    assert.ok(existsSync(restartNotePath(project)), 'and the refused launch leaves the restart note alone');
    // Another project that has everything this one has, so its only fault is not being this one.
    const other = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-other-project-'));
    try {
      mkdirSync(join(other, 'addons', 'gdharness_editor'), { recursive: true });
      writeFileSync(join(other, 'project.godot'), readFileSync(join(project, 'project.godot'), 'utf8'));
      const elsewhere = await launch(other);
      assert.match(elsewhere, /This server serves .*would dial that project's own server/s, elsewhere);
      assert.match(
        elsewhere,
        /with GDHARNESS_PROJECT set to .*editor_launch there/s,
        'names the server to start',
      );
    } finally {
      sweep(other);
    }

    // An editor arriving settles it, whoever opened it: the note is gone from disk, not merely
    // unreported, so the server after this one does not report a debt that was paid.
    await noteRestartBegun({
      projectPath: project,
      editorPid: 27040,
      ports: { lsp: 6005, dap: 6006 },
      quitAt: '2026-09-20T19:39:30.000Z',
      byPid: 4242,
    });
    const socket = new WebSocket(`ws://127.0.0.1:${port}/godot`);
    editor = socket;
    await new Promise<void>((settle, reject) => {
      socket.once('open', () => {
        settle();
      });
      socket.once('error', reject);
    });
    socket.on('message', (raw: Buffer) => {
      const message: unknown = JSON.parse(String(raw));
      if (isRecord(message) && message['type'] === 'tool_invoke') {
        socket.send(
          JSON.stringify({ type: 'tool_result', id: message['id'], success: true, result: { ok: true } }),
        );
      }
    });
    socket.send(JSON.stringify(greeting(project, { dap_port: 6006 })));
    let connected = false;
    for (let waited = 0; waited < 10_000 && !connected; waited += 100) {
      await delay(100);
      const now = parseTextContent(
        await server.request('tools/call', { name: 'editor_status', arguments: {} }),
      );
      connected = get(now, 'editor', 'connected') === true;
    }
    assert.ok(connected, 'the fake editor should have been greeted');
    const settled = parseTextContent(
      await server.request('tools/call', { name: 'editor_status', arguments: {} }),
    );
    assert.equal(get(settled, 'editor', 'restartInterrupted'), undefined, 'an editor being there settles it');
    assert.equal(
      existsSync(restartNotePath(project)),
      false,
      'and the note is taken down, not just unreported',
    );

    // The contrast from a server just as young with no note. It starts here because a server announces
    // itself as it starts, and the one it replaces stops at its next successor check ten seconds on.
    uninformed = new ServerProcess({ env: { GDHARNESS_PROJECT: project } });
    await uninformed.initialize('regression-test');
    const plain = parseTextContent(
      await uninformed.request('tools/call', { name: 'editor_status', arguments: {} }),
    );
    assert.equal(
      get(plain, 'editor', 'mayYetConnect'),
      true,
      'without the note a young server may yet be reached',
    );
    assert.equal(get(plain, 'editor', 'restartInterrupted'), undefined, 'and reports no restart');
  } finally {
    editor?.close();
    await server.stop();
    await uninformed?.stop();
    sweep(project);
  }
}

/**
 * A server whose project has a newer server stands down instead of holding a port. The replacement
 * waits for the predecessor to let go and ends on the configured port. The port is the fixture's
 * own, since the default is shared.
 */
export async function testASupersededServerStandsDown(): Promise<void> {
  const project = mkdtempSync(join(tmpdir(), 'gdharness-superseded-'));
  const announced = announcementPath(project);
  const port = await reservePort();
  const env = { GDHARNESS_PROJECT: project, GDHARNESS_BRIDGE_PORT: String(port) };

  const first = new ServerProcess({ env });
  let second: ServerProcess | null = null;
  try {
    await first.initialize('regression-test');
    const mine = readAnnouncement(announced);
    assert.ok(mine, 'the first server should announce, or this proves nothing');
    assert.equal(mine.port, port, 'on the port it was configured with');

    second = new ServerProcess({ env });
    await second.initialize('regression-test');
    const theirs = readAnnouncement(announced);
    assert.notEqual(theirs?.pid, mine.pid, 'the second server should take the announcement over');

    let ended = false;
    for (let waited = 0; waited < SUPERSEDED_LIMIT_MS && !ended; waited += 250) {
      await delay(250);
      ended = first.exited;
    }
    assert.ok(ended, `the superseded server should have stopped within ${SUPERSEDED_LIMIT_MS}ms`);

    assert.equal(
      readAnnouncement(announced)?.pid,
      theirs?.pid,
      'and should leave the live announcement where the editor reads it',
    );
    assert.equal(second.exited, false, 'while the server that replaced it carries on');

    // On the configured port once the predecessor has let go of it, not moved off it.
    const replacement = second;
    const editorOf = async (): Promise<unknown> =>
      get(
        parseTextContent(await replacement.request('tools/call', { name: 'editor_status', arguments: {} })),
        'editor',
      );
    let status = await editorOf();
    for (let waited = 0; get(status, 'bridgeHandover') !== undefined && waited < 20_000; waited += 250) {
      await delay(250);
      status = await editorOf();
    }
    assert.equal(
      get(status, 'port'),
      port,
      `the replacement took the configured port: ${JSON.stringify(status)}`,
    );
    assert.equal(get(status, 'portWanted'), undefined, JSON.stringify(status));
    assert.equal(readAnnouncement(announced)?.port, port, 'and announces that port');
  } finally {
    await first.stop();
    await second?.stop();
    sweep(project);
  }
}

/**
 * A server that turns away another project's editor stays up, through a real socket. The reason
 * naming both paths overran a close frame, and ws threw from inside the message handler.
 */
export async function testATurnedAwayEditorLeavesTheServerUp(): Promise<void> {
  const project = mkdtempSync(join(realpathSync(tmpdir()), `gdharness-turned-away-${'mine'.repeat(20)}-`));
  const port = await reservePort();
  const server = new ServerProcess({
    env: { GDHARNESS_PROJECT: project, GDHARNESS_BRIDGE_PORT: String(port) },
  });
  let socket: WebSocket | null = null;
  try {
    await server.initialize('regression-test');
    const opened = new WebSocket(`ws://127.0.0.1:${port}/godot`);
    socket = opened;
    await new Promise<void>((settle, reject) => {
      opened.once('open', () => {
        settle();
      });
      opened.once('error', reject);
    });
    const closed = new Promise<{ code: number; reason: string }>((settle) => {
      opened.once('close', (code: number, reason: Buffer) => {
        settle({ code, reason: String(reason) });
      });
    });
    opened.send(JSON.stringify(greeting(join(tmpdir(), `gdharness-turned-away-${'theirs'.repeat(15)}`))));
    const { code, reason } = await closed;
    assert.equal(code, 4001, `turned away as another project's editor: ${code} ${reason}`);
    assert.ok(reason.endsWith(basename(project)), `naming this project's folder: ${reason}`);
    const status = parseTextContent(
      await server.request('tools/call', { name: 'editor_status', arguments: {} }),
    );
    assert.equal(
      get(status, 'editor', 'port'),
      port,
      `and the server is still up: ${JSON.stringify(status)}`,
    );
  } finally {
    socket?.close();
    await server.stop();
    sweep(project);
  }
}

/**
 * A test server whose fixture names no bridge port is kept off the default, so it cannot take a
 * real editor's port and leave the real server finding it held.
 */
export async function testATestServerTakesNoRealEditorsPort(): Promise<void> {
  const server = new ServerProcess();
  try {
    await server.initialize('regression-test');
    const status = parseTextContent(
      await server.request('tools/call', { name: 'editor_status', arguments: {} }),
    );
    const bridge = asNumber(
      get(status, 'editor', 'port'),
      `the bridge is on a port: ${JSON.stringify(status)}`,
    );
    assert.notEqual(bridge, 6505, 'and not the default a real editor dials');
    assert.ok(
      bridge >= PORT_BAND.first && bridge <= PORT_BAND.last,
      `and from the band, which no port-zero listener is handed: ${bridge}`,
    );
  } finally {
    await server.stop();
  }
  // The suite's own pool stays full, so the failing top-ups run in a script with a pool of its own.
  const ran = spawnSyncHidden(process.execPath, [FAILED_TOP_UP], { encoding: 'utf8', timeout: 60_000 });
  assert.equal(ran.status, 0, `the failed top-up script ends cleanly: ${ran.stderr}`);
  const parsed: unknown = JSON.parse(ran.stdout.trim().split('\n').at(-1) ?? '{}');
  assert.ok(isRecord(parsed), `the script printed its result: ${ran.stdout}`);
  const told = parsed;
  assert.equal(told['unhandled'], 0, `a failed background top-up ends no run: ${ran.stdout}`);
  const taken = told['taken'];
  assert.ok(Array.isArray(taken) && taken.length === 24, `the pool gave its 24 numbers: ${ran.stdout}`);
  assert.ok(
    taken.every((port) => typeof port === 'number' && port >= PORT_BAND.first && port <= PORT_BAND.last),
    `and each from the band: ${ran.stdout}`,
  );
  assert.match(
    String(told['said']),
    /top-up failed: port 1120 /,
    'an empty pool names the top-up that failed',
  );
  assert.equal(told['next'], 1121, 'and a kept failure rejects no later reservation');
}

/**
 * A bridge stops within a few seconds while a socket that upgraded never answers its close, as an
 * editor busy importing does. ws waits thirty seconds for the close frame.
 */
export async function testABridgeStopsPromptlyWithASilentEditor(): Promise<void> {
  const bridge = createBridge(0, 1000, '127.0.0.1');
  await bridge.start();
  const client = createConnection(bridge.port, '127.0.0.1');
  try {
    await new Promise<void>((settle) => {
      client.once('connect', () => {
        settle();
      });
    });
    const answered = new Promise<string>((settle) => {
      client.once('data', (data: Buffer) => {
        settle(data.toString().split('\r\n')[0] ?? '');
      });
    });
    client.write(
      'GET /godot HTTP/1.1\r\nHost: 127.0.0.1\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n' +
        `Sec-WebSocket-Key: ${Buffer.from('the sample nonce').toString('base64')}\r\n` +
        'Sec-WebSocket-Version: 13\r\n\r\n',
    );
    assert.equal(await answered, 'HTTP/1.1 101 Switching Protocols', 'the socket upgraded');
    const began = performance.now();
    await bridge.stop();
    const took = performance.now() - began;
    assert.ok(took < 5000, `stop() ended a silent socket within the grace: ${String(Math.round(took))} ms`);
  } finally {
    client.destroy();
  }
}

/** A bridge told to listen on an IPv6 host upgrades an editor asking for /godot, as on any other. */
export async function testABridgeOnAnIpv6HostTakesItsEditors(): Promise<void> {
  const bridge = createBridge(0, 1000, '::1');
  await bridge.start();
  const client = createConnection(bridge.port, '::1');
  try {
    await new Promise<void>((settle) => {
      client.once('connect', () => {
        settle();
      });
    });
    const answered = new Promise<string>((settle) => {
      client.once('data', (data: Buffer) => {
        settle(data.toString().split('\r\n')[0] ?? '');
      });
      client.once('close', () => {
        settle('closed with no answer');
      });
    });
    client.write(
      `GET /godot HTTP/1.1\r\nHost: [::1]:${String(bridge.port)}\r\nUpgrade: websocket\r\n` +
        'Connection: Upgrade\r\n' +
        `Sec-WebSocket-Key: ${Buffer.from('the sample nonce').toString('base64')}\r\n` +
        'Sec-WebSocket-Version: 13\r\n\r\n',
    );
    assert.equal(await answered, 'HTTP/1.1 101 Switching Protocols', 'an editor on ::1 is upgraded');
  } finally {
    client.destroy();
    await bridge.stop();
  }
}

/**
 * godot_connected waits for the greeting to be taken. A gate's --import dialling the port is
 * turned away once it greets, and raising the event for it cleared the server's note that the
 * editor it closed is not coming back.
 */
export async function testAProcessTurnedAwayRaisesNoConnection(): Promise<void> {
  const raised = (bridge: ReturnType<typeof createBridge>): string[] => {
    const seen: string[] = [];
    bridge.on('godot_connected', () => {
      seen.push(bridge.isConnected() ? 'connected' : 'not connected');
    });
    return seen;
  };
  const gate = createBridge(0, 1000, '127.0.0.1');
  gate.identifyEditorsWith(() => Promise.resolve('--import'));
  const gateSeen = raised(gate);
  const importer = new FakeSocket('import');
  connectFake(gate, importer);
  importer.emit('message', Buffer.from(JSON.stringify(greeting(process.cwd(), { editor_pid: 7 }))));
  await delay(50);
  assert.equal(importer.closedWith?.code, 4002, JSON.stringify(importer.closedWith));
  assert.deepEqual(gateSeen, [], 'no event for a process that was turned away');

  const editor = createBridge(0, 1000, '127.0.0.1');
  editor.identifyEditorsWith(() => Promise.resolve(undefined));
  const editorSeen = raised(editor);
  const real = new FakeSocket('editor');
  connectFake(editor, real);
  saysHello(real, process.cwd());
  await delay(50);
  assert.deepEqual(editorSeen, ['connected'], 'one event for an editor, once it is connected');
}

/**
 * A socket turned away stays CLOSING until its peer answers, and a frame it sends then speaks for
 * its own process. Applied to the live connection, a late greeting from another project's editor
 * turned the live editor away.
 */
export function testAFrameFromASocketBeingClosedLeavesTheLiveEditor(): void {
  const bridge = createBridge(0, 1000, '127.0.0.1', 'D:/projects/mine');
  const theirs = new FakeSocket('theirs', 2);
  connectFake(bridge, theirs);
  saysHello(theirs, 'D:/projects/theirs');
  assert.equal(theirs.closedWith?.code, 4001, 'the other project is turned away');
  const mine = new FakeSocket('mine', 2);
  connectFake(bridge, mine);
  saysHello(mine, 'D:/projects/mine');
  assert.equal(bridge.isConnected(), true, 'the editor of this project connects');
  saysHello(theirs, 'D:/projects/theirs');
  assert.equal(mine.closedWith, null, `the live editor is left alone: ${JSON.stringify(mine.closedWith)}`);
  assert.equal(bridge.isConnected(), true);
}

/** A tool_result whose fields are the wrong type refuses its call at once, naming the fields. */
export async function testAReplyOfTheWrongShapeIsRefusedAtOnce(): Promise<void> {
  const bridge = createBridge(0, 20_000, '127.0.0.1');
  const socket = new FakeSocket('editor');
  connectFake(bridge, socket);
  saysHello(socket, process.cwd());
  const began = Date.now();
  const outcome = bridge.invokeTool('scene_tree', {}).then(
    () => 'answered',
    (error: unknown) => errorMessage(error),
  );
  const asked = socket.sent
    .map((payload) => JSON.parse(String(payload)) as unknown)
    .find((payload) => get(payload, 'type') === 'tool_invoke');
  const id = asString(get(asked, 'id'));
  socket.emit(
    'message',
    Buffer.from(JSON.stringify({ type: 'tool_result', id, success: 'true', busy: 1, result: {} })),
  );
  assert.equal(
    await outcome,
    'The editor answered scene_tree with a reply gdharness cannot read: success is "true", not a boolean, busy is 1, not a boolean. Sending the call again gets the same reply.',
  );
  assert.ok(Date.now() - began < 5000, 'without waiting for the timeout');
  assert.deepEqual(bridge.getStatus().pendingRequests, 0, 'and nothing is left waiting');
}

interface Checkouts {
  readonly main: string;
  readonly worktree: string;
  readonly separate: string;
  readonly unrelated: string;
  readonly nowhere: string;
  readonly root: string;
}

/** A project in a repository, in a linked worktree of it, and in a second repository. Null without git. */
function aRepositoryWithAWorktree(): Checkouts | null {
  const root = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-worktrees-'));
  // A git hook exports these, and git reads them before the working directory.
  const env = { ...process.env };
  for (const name of ['GIT_DIR', 'GIT_WORK_TREE', 'GIT_INDEX_FILE', 'GIT_COMMON_DIR']) {
    delete env[name];
  }
  const git = (where: string, ...gitArgs: string[]): number | null =>
    spawnSyncHidden('git', ['-c', 'user.name=test', '-c', 'user.email=test@example.com', ...gitArgs], {
      cwd: where,
      encoding: 'utf8',
      timeout: 60_000,
      env,
    }).status;
  const repository = (name: string): string => {
    const folder = join(root, name);
    mkdirSync(folder);
    return folder;
  };
  const project = (folder: string): string => {
    const game = join(folder, 'game');
    mkdirSync(join(game, 'addons', 'gdharness_editor'), { recursive: true });
    writeFileSync(
      join(game, 'project.godot'),
      'config_version=5\n\n[application]\nconfig/name="Worktrees"\n\n[editor_plugins]\nenabled=PackedStringArray("res://addons/gdharness_editor/plugin.cfg")\n',
    );
    return game;
  };
  const main = repository('repo');
  const separate = repository('separate');
  if (git(main, 'init', '-q') !== 0 || git(separate, 'init', '-q') !== 0) {
    sweep(root);
    return null;
  }
  const worktreeFolder = join(root, 'repo-worktree');
  const unrelatedFolder = join(root, 'repo-unrelated');
  const added =
    git(main, 'commit', '--allow-empty', '-q', '-m', 'first') === 0 &&
    git(main, 'worktree', 'add', '-q', '-b', 'other', worktreeFolder) === 0 &&
    git(main, 'worktree', 'add', '-q', '-b', 'third', unrelatedFolder) === 0;
  if (!added) {
    sweep(root);
    return null;
  }
  return {
    root,
    main: project(main),
    worktree: project(worktreeFolder),
    unrelated: project(unrelatedFolder),
    separate: project(separate),
    nowhere: project(repository('nowhere')),
  };
}

/** The close code an editor of [param project] is sent on greeting [param port], or null when it stays. */
async function greetAndSeeTheClose(port: number, project: string): Promise<number | null> {
  const socket = new WebSocket(`ws://127.0.0.1:${port}/godot`);
  try {
    await new Promise<void>((settle, reject) => {
      socket.once('open', () => {
        settle();
      });
      socket.once('error', reject);
    });
    const closed = new Promise<number | null>((settle) => {
      socket.once('close', (code: number) => {
        settle(code);
      });
    });
    socket.send(JSON.stringify(greeting(project)));
    return await Promise.race([closed, delay(3000).then(() => null)]);
  } finally {
    socket.terminate();
  }
}

async function editorStatusOf(server: ServerProcess): Promise<unknown> {
  return get(
    parseTextContent(await server.request('tools/call', { name: 'editor_status', arguments: {} })),
    'editor',
  );
}

/**
 * An editor opened on a worktree of the served project connects to this server, which announces
 * itself in the worktree and routes calls naming it to that editor.
 */
export async function testAWorktreesEditorIsOpenedAndServed(): Promise<void> {
  const checkouts = aRepositoryWithAWorktree();
  if (checkouts === null) {
    console.log('worktree regression skipped (no git)');
    return;
  }
  const port = await reservePort();
  const server = new ServerProcess({
    env: {
      GDHARNESS_PROJECT: checkouts.main,
      GDHARNESS_BRIDGE_PORT: String(port),
      GODOT_PATH: standInEngine(),
    },
  });
  let editor: WebSocket | null = null;
  try {
    await server.initialize('regression-test');
    assert.equal(
      await greetAndSeeTheClose(port, checkouts.worktree),
      4001,
      'an editor of a worktree nobody opened is turned away',
    );
    const opened = parseTextContent(
      await server.request('tools/call', {
        name: 'editor_launch',
        arguments: { op: 'open', projectPath: checkouts.worktree },
      }),
    );
    assert.equal(get(opened, 'launched'), true, JSON.stringify(opened));
    assert.equal(get(opened, 'projectPath'), checkouts.worktree);
    const announced = readAnnouncement(announcementPath(checkouts.worktree));
    assert.equal(announced?.pid, server.child.pid, 'the worktree names this server');
    assert.equal(announced?.port, port, 'and its port');

    const invoked: string[] = [];
    editor = await greetAsAStandInEditor(server, port, checkouts.worktree, (socket, id) => {
      socket.send(JSON.stringify({ type: 'tool_result', id, success: true, result: { ok: true } }));
    });
    editor.on('message', (raw: Buffer) => {
      const message: unknown = JSON.parse(String(raw));
      if (isRecord(message) && message['type'] === 'tool_invoke') {
        invoked.push(String(message['tool']));
      }
    });
    const status = await editorStatusOf(server);
    assert.equal(get(status, 'connected'), true, JSON.stringify(status));
    assert.equal(get(status, 'projectPath'), checkouts.worktree, JSON.stringify(status));
    await server.request('tools/call', {
      name: 'resource_edit',
      arguments: {
        projectPath: checkouts.worktree,
        resourcePath: 'res://ui.tres',
        op: 'modify',
        properties: {},
      },
    });
    assert.ok(
      invoked.includes('modify_resource'),
      `the editor of the worktree was asked: ${invoked.join(',')}`,
    );
  } finally {
    editor?.terminate();
    await server.stop();
    sweep(checkouts.root);
  }
}

/**
 * The main checkout and a worktree take turns on one server, and neither touches the other's restart
 * note, editor log or announcement while the other is connected.
 */
export async function testTwoCheckoutsTakeTurnsOnOneServer(): Promise<void> {
  const checkouts = aRepositoryWithAWorktree();
  if (checkouts === null) {
    console.log('worktree regression skipped (no git)');
    return;
  }
  const { main, worktree } = checkouts;
  const port = await reservePort();
  const server = new ServerProcess({
    env: { GDHARNESS_PROJECT: main, GDHARNESS_BRIDGE_PORT: String(port), GODOT_PATH: standInEngine() },
  });
  const editors: WebSocket[] = [];
  try {
    await server.initialize('regression-test');
    await noteRestartBegun({
      projectPath: main,
      editorPid: 27040,
      ports: { lsp: 6005, dap: 6006 },
      quitAt: '2026-09-20T19:39:30.000Z',
      byPid: 4242,
    });
    mkdirSync(dirname(editorLogPath(main)), { recursive: true });
    writeFileSync(editorLogPath(main), 'a line of the main editor\n');
    const opened = parseTextContent(
      await server.request('tools/call', {
        name: 'editor_launch',
        arguments: { op: 'open', projectPath: worktree },
      }),
    );
    assert.equal(get(opened, 'launched'), true, JSON.stringify(opened));
    editors.push(await greetAsAStandInEditor(server, port, worktree));
    const first = await editorStatusOf(server);
    assert.equal(get(first, 'projectPath'), worktree, JSON.stringify(first));
    assert.ok(restartOwed(main), "the worktree's editor does not settle the main project's restart");
    assert.match(readFileSync(editorLogPath(main), 'utf8'), /a line of the main editor/);
    assert.equal(readAnnouncement(announcementPath(main))?.pid, server.child.pid);

    editors[0]?.close();
    let gone = false;
    for (let waited = 0; waited < 10_000 && !gone; waited += 100) {
      await delay(100);
      gone = get(await editorStatusOf(server), 'connected') === false;
    }
    assert.ok(gone, "the worktree's editor leaves");
    editors.push(await greetAsAStandInEditor(server, port, main));
    const second = await editorStatusOf(server);
    assert.equal(get(second, 'projectPath'), main, JSON.stringify(second));
    assert.equal(
      await greetAndSeeTheClose(port, worktree),
      4000,
      'a second editor waits for the first, even from an admitted worktree',
    );
  } finally {
    for (const editor of editors) {
      editor.terminate();
    }
    // Ended by closing its input, since a kill gives it no time to withdraw.
    const ended = new Promise<void>((done) => {
      server.child.once('exit', () => {
        done();
      });
    });
    server.child.stdin?.end();
    await Promise.race([ended, delay(10_000)]);
    await server.stop();
  }
  try {
    assert.equal(
      existsSync(announcementPath(main)),
      false,
      'the server ending withdraws its own announcement',
    );
    assert.equal(existsSync(announcementPath(worktree)), false, "and the worktree's");
  } finally {
    sweep(checkouts.root);
  }
}

/**
 * A folder that is no worktree of the served project is refused as ever, a worktree another live
 * server serves is refused, and the bridge lets in only folders it was told of.
 */
export async function testAFolderThatIsNoWorktreeIsStillRefused(): Promise<void> {
  const checkouts = aRepositoryWithAWorktree();
  if (checkouts === null) {
    console.log('worktree regression skipped (no git)');
    return;
  }
  const { main, separate, nowhere, unrelated } = checkouts;
  const port = await reservePort();
  const server = new ServerProcess({
    env: { GDHARNESS_PROJECT: main, GDHARNESS_BRIDGE_PORT: String(port), GODOT_PATH: standInEngine() },
  });
  const launch = async (projectPath: string): Promise<string> =>
    textOf(
      await server.request('tools/call', { name: 'editor_launch', arguments: { op: 'open', projectPath } }),
    ) ?? '';
  const first = (own: string, path: string): string =>
    `This server serves ${own}, and an editor of ${path} would dial that project's own server rather than this one.`;
  try {
    await server.initialize('regression-test');
    assert.match(
      await launch(separate),
      new RegExp(
        `^${escapeForPattern(first(main, separate))} Git does not show ${escapeForPattern(separate)} as this server's project in another worktree of the same repository, which is the one other folder an editor is opened on from here\\.`,
      ),
    );
    const git = spawnSyncHidden(
      'git',
      [
        '-C',
        nowhere,
        'rev-parse',
        '--path-format=absolute',
        '--git-common-dir',
        '--show-toplevel',
        '--show-prefix',
      ],
      { encoding: 'utf8', timeout: 60_000 },
    );
    const said = git.stderr.split(/\r?\n/).find((line) => line.trim() !== '');
    assert.ok(said, 'git says why the folder is not a repository');
    assert.ok(
      (await launch(nowhere)).startsWith(
        `${first(main, nowhere)} A git worktree of this server's project is opened from here, and git could not say whether ${nowhere} is one: ${nowhere}: ${said}.`,
      ),
    );
    assert.deepEqual(await projectInAnotherWorktree(main, unrelated, 'gdharness-no-such-git'), {
      answer: 'unknown',
      why: 'git is not on PATH',
    });

    await announceBridge(unrelated, { host: '127.0.0.1', port: 1, version: SERVER_VERSION });
    const held = await launch(unrelated);
    assert.match(
      held,
      new RegExp(
        `^${escapeForPattern(unrelated)} is a worktree of this server's project, and gdharness server pid ${process.pid} already serves it`,
      ),
    );
    assert.equal(
      readAnnouncement(announcementPath(unrelated))?.pid,
      process.pid,
      'and its announcement stays',
    );
    rmSync(announcementPath(unrelated));

    assert.equal(await greetAndSeeTheClose(port, separate), 4001, 'a separate repository is turned away');
    assert.equal(await greetAndSeeTheClose(port, unrelated), 4001, 'and a worktree no open has named');
  } finally {
    await server.stop();
  }
  try {
    const mine = resolve('/gdharness-worktree-mine');
    const theirs = resolve('/gdharness-worktree-theirs');
    const bridge = createBridge(0, 1000, '127.0.0.1', mine);
    const before = new FakeSocket('before');
    connectFake(bridge, before);
    saysHello(before, theirs);
    assert.equal(before.closedWith?.code, 4001, 'a folder the bridge was not told of is turned away');
    bridge.alsoServe(theirs);
    const after = new FakeSocket('after');
    connectFake(bridge, after);
    saysHello(after, theirs);
    assert.equal(bridge.getStatus().connected, true, 'and one it was told of connects');
    assert.equal(bridge.getStatus().projectPath, theirs);
  } finally {
    sweep(checkouts.root);
  }
}

function escapeForPattern(literal: string): string {
  return literal.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}
