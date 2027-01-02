import assert from 'node:assert/strict';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { WebSocket } from 'ws';
import { alive } from '../../src/alive.js';
import { howTheEditorEnded } from '../../src/editor-end.js';
import { editorLogPath, readEditorLogNote } from '../../src/editor-log.js';
import {
  descendantsIn,
  processTree,
  startTimesOf,
  whyTheProcessTreeFailed,
} from '../../src/process-children.js';
import { processHelperAssembly } from '../../src/process-table.js';
import { installAddons } from '../../src/setup.js';
import type { ChildProcess } from '../../src/spawn.js';
import { spawnHidden } from '../../src/spawn.js';
import { bridgeKeyHeaders } from '../support/bridge-key.js';
import { untilNothingRunsUnder } from '../support/engines.js';
import { greeting } from '../support/greeting.js';
import { asNumber, get, text } from '../support/json.js';
import type { JsonRpcMessage } from '../support/json-rpc.js';
import { isRecord, parseTextContent, textOf } from '../support/json-rpc.js';
import { MetProcesses } from '../support/met.js';
import { killTheTree } from '../support/regression/other-project-editor.js';
import { resolveGodotPath } from '../support/regression/scene-projects.js';
import { delay, isAlive } from '../support/regression/waiting.js';
import { reservePort, ServerProcess } from '../support/server.js';
import { sweep } from '../support/sweep.js';

export async function testAnEditorStartedByAnEditorSaysSo(): Promise<void> {
  const godotPath = resolveGodotPath();
  if (!godotPath) {
    if (process.env['GDHARNESS_REQUIRE_GODOT']) {
      throw new Error('GDHARNESS_REQUIRE_GODOT is set and GODOT_PATH names no existing file.');
    }
    console.log('editor started by an editor regression skipped (Godot not found)');
    return;
  }
  for (const how of ['by a server', 'by an editor'] as const) {
    await startAnEditorAndReadWhoStartedIt(godotPath, how);
  }
}

async function startAnEditorAndReadWhoStartedIt(
  godotPath: string,
  how: 'by a server' | 'by an editor',
): Promise<void> {
  const project = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-inherited-'));
  const home = join(project, '.home');
  mkdirSync(home, { recursive: true });
  const [bridgePort, lspPort, dapPort] = [await reservePort(), await reservePort(), await reservePort()];
  const own = {
    HOME: home,
    USERPROFILE: home,
    APPDATA: home,
    LOCALAPPDATA: home,
    XDG_CONFIG_HOME: home,
    XDG_DATA_HOME: home,
    XDG_CACHE_HOME: home,
    GDHARNESS_RUNTIME_DIR: join(home, 'runtime'),
  };
  const server = new ServerProcess({
    env: { GDHARNESS_BRIDGE_PORT: String(bridgePort), GDHARNESS_PROJECT: project, ...own },
  });
  let editor: ChildProcess | null = null;
  try {
    installAddons(project);
    writeFileSync(
      join(project, 'project.godot'),
      'config_version=5\n\n[application]\n\nconfig/name="Inherited"\n\n[editor_plugins]\n\n' +
        'enabled=PackedStringArray("res://addons/gdharness_editor/plugin.cfg")\n',
    );
    await server.initialize('regression-test');
    const inherited = how === 'by an editor';
    editor = spawnHidden(
      godotPath,
      [
        '--editor',
        '--headless',
        '--path',
        project,
        ...(inherited ? [] : ['--lsp-port', String(lspPort), '--dap-port', String(dapPort)]),
      ],
      {
        env: {
          ...process.env,
          ...own,
          GDHARNESS_BRIDGE_PORT: String(bridgePort),
          GDHARNESS_LSP_PORT: String(lspPort),
          GDHARNESS_DAP_PORT: String(dapPort),
          GDHARNESS_OPENED_BY_A_SERVER: '1',
          ...(inherited ? { GDHARNESS_EDITOR_PID: String(process.pid) } : {}),
        },
        stdio: 'ignore',
      },
    );
    const greeted = await waitForTheEditorToGreet(server);
    assert.ok(greeted !== null, `the ${how} editor should have greeted`);
    const said = JSON.stringify(greeted);
    assert.equal(get(greeted, 'editorPid'), editor.pid, `it is the editor started here: ${said}`);
    assertWhoStartedTheGreetingEditor(greeted, inherited, { lspPort, dapPort });
  } finally {
    editor?.kill();
    await server.stop();
    sweep(project);
  }
}

async function waitForTheEditorToGreet(server: ServerProcess): Promise<unknown> {
  for (let waited = 0; waited < 60_000; waited += 250) {
    await delay(250);
    const now = get(
      parseTextContent(await server.request('tools/call', { name: 'editor_status', arguments: {} })),
      'editor',
    );
    if (typeof get(now, 'projectPath') === 'string') {
      return now;
    }
  }
  return null;
}

function assertWhoStartedTheGreetingEditor(
  greeted: unknown,
  inherited: boolean,
  ports: { readonly lspPort: number; readonly dapPort: number },
): void {
  const said = JSON.stringify(greeted);
  if (inherited) {
    assert.equal(get(greeted, 'startedByAnEditor'), true, `it says another editor started it: ${said}`);
    assert.equal(get(greeted, 'openedByAServer'), false, `and not that a server did: ${said}`);
    assert.notEqual(get(greeted, 'lspPort'), ports.lspPort, `nor the port it never bound: ${said}`);
    assert.notEqual(get(greeted, 'dapPort'), ports.dapPort, said);
    assert.match(text(get(greeted, 'startedByAnEditorNote')), /Another editor started this one/, said);
  } else {
    assert.equal(get(greeted, 'startedByAnEditor'), false, said);
    assert.equal(get(greeted, 'openedByAServer'), true, said);
    assert.equal(
      get(greeted, 'lspPort'),
      ports.lspPort,
      `a server's editor serves what it was given: ${said}`,
    );
    assert.equal(get(greeted, 'dapPort'), ports.dapPort, said);
  }
}

export async function testACallWaitsForTheEditorThisServerOpened(): Promise<void> {
  const godotPath = resolveGodotPath();
  if (!godotPath) {
    if (process.env['GDHARNESS_REQUIRE_GODOT']) {
      throw new Error('GDHARNESS_REQUIRE_GODOT is set and GODOT_PATH names no existing file.');
    }
    console.log('call waits for the opened editor regression skipped (Godot not found)');
    return;
  }
  const project = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-awaited-'));
  const home = join(project, '.home');
  const workdir = join(project, '.workdir');
  const temp = join(project, '.temp');
  for (const directory of [home, workdir, temp]) {
    mkdirSync(directory, { recursive: true });
  }
  const windows = process.platform === 'win32';
  const own = {
    HOME: home,
    APPDATA: home,
    LOCALAPPDATA: home,
    XDG_CONFIG_HOME: home,
    XDG_DATA_HOME: home,
    XDG_CACHE_HOME: home,
    GDHARNESS_RUNTIME_DIR: join(home, 'runtime'),
    ...(windows ? { USERPROFILE: home, TEMP: temp, TMP: temp } : {}),
  };
  // Only a refused process helper leaves the server a PowerShell that lasts long enough to save a cache.
  if (windows) {
    mkdirSync(processHelperAssembly(temp));
  }
  const port = await reservePort();
  const waitMs = 8_000;
  // Named, PowerShell saves its cache at that path. Set empty, it saves none. So it is removed from the inherited environment.
  const cachePathVariable = 'PSModuleAnalysisCachePath';
  const inheritedCachePath = process.env[cachePathVariable];
  delete process.env[cachePathVariable];
  const server = new ServerProcess({
    env: {
      ...own,
      GDHARNESS_PROJECT: project,
      GDHARNESS_BRIDGE_PORT: String(port),
      GODOT_PATH: godotPath,
      GDHARNESS_EDITOR_RESTART_TIMEOUT_MS: String(waitMs),
    },
    cwd: workdir,
  });
  if (inheritedCachePath !== undefined) {
    process.env[cachePathVariable] = inheritedCachePath;
  }
  const sceneCreate = async (): Promise<JsonRpcMessage> =>
    await server.request(
      'tools/call',
      {
        name: 'scene_create',
        arguments: { op: 'create', projectPath: project, scenePath: 'res://made.tscn', rootNodeType: 'Node' },
      },
      60_000,
    );
  const run: AwaitedEditorRun = {
    project,
    port,
    server,
    met: new MetProcesses(),
    waitMs,
    windows,
    temp,
    workdir,
    cachePathVariable,
    inheritedCachePath,
    sceneCreate,
    pid: 0,
    launchedAt: 0,
    socket: null,
  };
  try {
    await openAnEditorThatNeverConnects(run);
    await callWaitsForTheEditorThatArrives(run);
    await assertACallToAnEditorThatNeverArrivesNamesIt(run);
    await assertLanguageServerCallsWaitForTheOpenedEditor(run);
    await assertThePowerShellSavedItsCacheInTheTemporaryDirectory(run);
    await assertCloseEndsAnEditorThatNeverConnected(run);
  } finally {
    run.socket?.close();
    await run.met.end();
    await run.met.gone(run.pid, 10_000);
    await server.stop();
    await untilNothingRunsUnder(project, 15_000);
    sweep(project);
  }
}

interface AwaitedEditorRun {
  readonly project: string;
  readonly port: number;
  readonly server: ServerProcess;
  readonly met: MetProcesses;
  readonly waitMs: number;
  readonly windows: boolean;
  readonly temp: string;
  readonly workdir: string;
  readonly cachePathVariable: string;
  readonly inheritedCachePath: string | undefined;
  readonly sceneCreate: () => Promise<JsonRpcMessage>;
  pid: number;
  launchedAt: number;
  socket: WebSocket | null;
}

async function openAnEditorThatNeverConnects(run: AwaitedEditorRun): Promise<void> {
  const { project, server, met } = run;
  writeFileSync(
    join(project, 'project.godot'),
    'config_version=5\n\n[application]\nconfig/name="Awaited"\n\n[editor_plugins]\nenabled=PackedStringArray("res://addons/gdharness_editor/plugin.cfg")\n',
  );
  mkdirSync(join(project, 'addons', 'gdharness_editor'), { recursive: true });
  await server.initialize('regression-test');
  run.launchedAt = Date.now();
  const opened = parseTextContent(
    await server.request('tools/call', {
      name: 'editor_launch',
      arguments: { op: 'open', projectPath: project, hidden: true },
    }),
  );
  const pid = asNumber(get(opened, 'pid'), 'pid');
  run.pid = pid;
  await met.meet(pid);
  assert.ok(alive(pid), `the fixture needs the opened editor running: ${JSON.stringify(opened)}`);
  const began = (await startTimesOf([pid])).get(pid);
  const noted = readEditorLogNote(project);
  assert.deepEqual([noted?.pid, noted?.processStartedAt], [pid, began], JSON.stringify(noted));
}

async function callWaitsForTheEditorThatArrives(run: AwaitedEditorRun): Promise<void> {
  const { project, port, server, sceneCreate } = run;
  const asked = sceneCreate();
  await delay(1_500);
  const invoked: string[] = [];
  const arriving = new WebSocket(`ws://127.0.0.1:${port}/godot`, bridgeKeyHeaders(project, port));
  run.socket = arriving;
  await new Promise<void>((settle, reject) => {
    arriving.once('open', () => {
      settle();
    });
    arriving.once('error', reject);
  });
  arriving.on('message', (raw: Buffer) => {
    const message: unknown = JSON.parse(String(raw));
    if (isRecord(message) && message['type'] === 'tool_invoke') {
      invoked.push(String(message['tool']));
      arriving.send(
        JSON.stringify({
          type: 'tool_result',
          id: message['id'],
          success: true,
          result: { scenePath: 'res://made.tscn' },
        }),
      );
    }
  });
  arriving.send(JSON.stringify(greeting(project)));
  const answered = await asked;
  assert.notEqual(
    get(answered.result, 'isError'),
    true,
    `the call made before the editor arrived waits for it: ${textOf(answered)}\nthe editor ${howTheEditorEnded(project, readEditorLogNote(project)?.pid ?? run.pid)}; its console:\n${
      existsSync(editorLogPath(project))
        ? readFileSync(editorLogPath(project), 'utf8').slice(-2000)
        : '(none)'
    }`,
  );
  const lives = readEditorLogNote(project)?.pid;
  if (lives !== undefined && lives !== run.pid) {
    run.pid = lives;
    await run.met.meet(lives);
  }
  assert.deepEqual(invoked, ['create_scene'], 'and is answered by the editor that arrived');

  arriving.close();
  run.socket = null;
  for (let waited = 0; waited < 10_000; waited += 100) {
    const status = parseTextContent(
      await server.request('tools/call', { name: 'editor_status', arguments: {} }),
    );
    if (get(status, 'editor', 'connected') === false) {
      break;
    }
    await delay(100);
  }
}

async function assertACallToAnEditorThatNeverArrivesNamesIt(run: AwaitedEditorRun): Promise<void> {
  const { project, pid, waitMs, sceneCreate } = run;
  const refused = textOf(await sceneCreate()) ?? '';
  assert.ok(
    refused.startsWith(
      `Editor not connected: the editor this server opened on ${project}, pid ${pid}, is still running and has not reached the bridge in the ${String(waitMs / 1000)}s this call waited.`,
    ),
    `one that does not arrive is named, and waited for as long as a restart waits: ${refused}`,
  );
  assert.doesNotMatch(refused, /Open the project in the editor with editor_launch/, refused);
  assert.match(refused, /- Ask again: the call waits for this editor rather than opening another\n/, refused);
}

async function assertLanguageServerCallsWaitForTheOpenedEditor(run: AwaitedEditorRun): Promise<void> {
  const { project, server, pid } = run;
  writeFileSync(join(project, 'asked.gd'), 'extends Node\n\n\nfunc greet() -> void:\n\tpass\n');
  const languageServerCalls: ReadonlyArray<readonly [string, Record<string, unknown>]> = [
    ['script_diagnostics', { scriptPath: 'res://asked.gd' }],
    ['script_info', { op: 'symbols', scriptPath: 'res://asked.gd' }],
    [
      'script_edit',
      { op: 'rename', scriptPath: 'res://asked.gd', symbol: 'greet', newName: 'welcome', preview: true },
    ],
  ];
  const answers = new Map<string, string>();
  for (const [name, asks] of languageServerCalls) {
    const answer = await server.request(
      'tools/call',
      { name, arguments: { projectPath: project, ...asks } },
      60_000,
    );
    answers.set(name, textOf(answer) ?? '');
  }
  const waiting = `Editor not connected: the editor this server opened on ${project}, pid ${pid}, is still running and has not reached the bridge`;
  assert.deepEqual(
    [...answers].filter(([, answer]) => !answer.startsWith(waiting)).map(([name]) => name),
    [],
    `each waits for the editor this server opened, and names it: ${JSON.stringify(Object.fromEntries(answers))}`,
  );
  const rebind =
    textOf(
      await server.request('tools/call', { name: 'editor_launch', arguments: { op: 'rebind' } }, 60_000),
    ) ?? '';
  assert.ok(rebind.startsWith(waiting), `a rebind waits for it as well: ${rebind}`);
}

async function assertThePowerShellSavedItsCacheInTheTemporaryDirectory(run: AwaitedEditorRun): Promise<void> {
  const { windows, temp, workdir, launchedAt, cachePathVariable, inheritedCachePath } = run;
  if (windows) {
    // PowerShell saves its module cache about thirteen seconds after first loading a module.
    const cache = join(temp, 'Microsoft', 'Windows', 'PowerShell', 'ModuleAnalysisCache');
    for (let waited = 0; waited < 40_000 && !existsSync(cache); waited += 250) {
      await delay(250);
    }
    assert.ok(
      existsSync(cache),
      `the PowerShell the server runs saved its module cache in the temporary directory (the suite had ${cachePathVariable} ${inheritedCachePath === undefined ? 'unset' : `as ${inheritedCachePath}`}, which the server was not given)`,
    );
    await delay(Math.max(0, launchedAt + 25_000 - Date.now()));
    assert.deepEqual(readdirSync(workdir), [], 'and nothing in the directory the server runs in');
  }
}

async function assertCloseEndsAnEditorThatNeverConnected(run: AwaitedEditorRun): Promise<void> {
  const { server, pid, met } = run;
  const closed = parseTextContent(
    await server.request('tools/call', { name: 'editor_launch', arguments: { op: 'close' } }),
  );
  assert.equal(
    get(closed, 'closed'),
    true,
    `close ends the editor that never connected: ${JSON.stringify(closed)}`,
  );
  assert.equal(get(closed, 'beforeConnecting'), true, JSON.stringify(closed));
  assert.equal(get(closed, 'editorPid'), pid, JSON.stringify(closed));
  assert.equal(await met.runs(pid), false, 'and its process is gone');
}

export async function testALaunchIsOutsideTheServersTree(): Promise<void> {
  const scratch = mkdtempSync(join(tmpdir(), 'gdharness-outside-'));
  const met = new MetProcesses();
  let standIn: ReturnType<typeof spawnHidden> | null = null;
  try {
    const pidFile = join(scratch, 'launched.txt');
    const server = join(scratch, 'server.mjs');
    writeFileSync(
      server,
      [
        `import { renameSync, writeFileSync } from 'node:fs';`,
        `import { launchOutsideTheTree } from ${JSON.stringify(pathToFileURL(resolve('build', 'outside.js')).href)};`,
        `const launched = await launchOutsideTheTree(`,
        `  { command: process.execPath, args: ['-e', 'setTimeout(() => {}, 120000)'] },`,
        `  process.execPath,`,
        `  ${JSON.stringify(resolve('build', 'keeper.js'))},`,
        `);`,
        // Renamed into place: a macOS runner read the file empty before the write finished.
        `writeFileSync(${JSON.stringify(`${pidFile}.part`)}, JSON.stringify(launched));`,
        `renameSync(${JSON.stringify(`${pidFile}.part`)}, ${JSON.stringify(pidFile)});`,
        `setInterval(() => {}, 1000);`,
      ].join('\n'),
    );
    standIn = spawnHidden(process.execPath, [server], { stdio: 'ignore' });
    for (let waited = 0; waited < 20_000 && !existsSync(pidFile); waited += 100) {
      await delay(100);
    }
    const said: unknown = JSON.parse(readFileSync(pidFile, 'utf8'));
    const launched = asNumber(get(said, 'pid'));
    await met.meet(launched);
    assert.ok(isAlive(launched), `the launch should be running: ${JSON.stringify(said)}`);

    const tree = await processTree();
    assert.ok(
      tree !== undefined,
      `the platform should list its processes for this to prove anything: ${whyTheProcessTreeFailed() ?? 'no reason recorded'}`,
    );
    assert.ok(standIn.pid !== undefined && tree.has(standIn.pid), 'the stand-in server should be listed');
    assert.ok(
      !descendantsIn(tree, standIn.pid).includes(launched),
      `the launch should be in no branch of the server's tree: pid ${launched}`,
    );

    await killTheTree(standIn.pid);
    await delay(1_000);
    assert.equal(isAlive(standIn.pid), false, 'the tree kill should have ended the stand-in server');
    assert.equal(await met.runs(launched), true, `and left the launch running: pid ${launched}`);
  } finally {
    standIn?.kill();
    await met.end();
    sweep(scratch);
  }
}
