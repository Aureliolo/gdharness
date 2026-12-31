import assert from 'node:assert/strict';
import { cpSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { WebSocket } from 'ws';
import { SLOT_COUNT_VARIABLE } from '../../src/engine-slots.js';
import { runRecordPath } from '../../src/run-record.js';
import { RUNTIME_PROTOCOL } from '../../src/runtime-announcements.js';
import { SERVER_VERSION } from '../../src/server-version.js';
import { shippedRuntimeDigest } from '../../src/setup.js';
import type { ChildProcess } from '../../src/spawn.js';
import { spawnHidden, spawnSyncHidden } from '../../src/spawn.js';
import { bridgeKeyHeaders } from '../support/bridge-key.js';
import { greeting } from '../support/greeting.js';
import { asNumber, asObject, get, text } from '../support/json.js';
import { parseTextContent, textOf } from '../support/json-rpc.js';
import { MetProcesses } from '../support/met.js';
import { jsonOf, killTheTree } from '../support/regression/other-project-editor.js';
import { ENGINE_CALL_TIMEOUT_MS } from '../support/regression/played-games.js';
import { standInEngine } from '../support/regression/playing-editor.js';
import { resolveGodotPath } from '../support/regression/scene-projects.js';
import { delay, isAlive } from '../support/regression/waiting.js';
import { reservePort, ServerProcess } from '../support/server.js';
import { slotCountForEngines } from '../support/slots.js';
import { sweep } from '../support/sweep.js';

export async function testAGameNoNoteNamesIsStoppedByItsNumber(): Promise<void> {
  const godotPath = resolveGodotPath();
  if (!godotPath) {
    if (process.env['GDHARNESS_REQUIRE_GODOT']) {
      throw new Error('GDHARNESS_REQUIRE_GODOT is set and GODOT_PATH names no existing file.');
    }
    console.log('stopped by its number regression skipped (Godot not found)');
    return;
  }
  const project = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-by-number-'));
  const runtime = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-by-number-runtime-'));
  const env = { GODOT_PATH: godotPath, GDHARNESS_PROJECT: project, GDHARNESS_RUNTIME_DIR: runtime };
  const bystander = spawnHidden(process.execPath, ['--eval', 'setTimeout(() => {}, 120_000)', project], {
    stdio: 'ignore',
  });
  const first = new ServerProcess({ env: { ...env, GDHARNESS_EDITOR_PID: String(bystander.pid ?? 0) } });
  let second: ServerProcess | null = null;
  let game: number;
  const met = new MetProcesses();
  try {
    writeFileSync(
      join(project, 'project.godot'),
      '; Engine configuration file.\nconfig_version=5\n\n[application]\nconfig/name="By number"\n' +
        'run/main_scene="res://main.tscn"\n\n[autoload]\n\n' +
        'GdharnessRuntime="*res://addons/gdharness_runtime/runtime_autoload.gd"\n',
    );
    writeFileSync(join(project, 'main.tscn'), '[gd_scene format=3]\n\n[node name="Main" type="Node"]\n');
    cpSync(
      join('src', 'godot', 'addons', 'gdharness_runtime'),
      join(project, 'addons', 'gdharness_runtime'),
      {
        recursive: true,
      },
    );
    await first.initialize('regression-test');
    const started = await first.request(
      'tools/call',
      {
        name: 'editor_run',
        arguments: { projectPath: project, op: 'start', headless: true, runtimeWaitMs: 30_000 },
      },
      ENGINE_CALL_TIMEOUT_MS,
    );
    const startedAnswer = parseTextContent(started);
    assert.equal(
      get(get(startedAnswer, 'runtime'), 'listening'),
      true,
      `the game should have announced its runtime: ${textOf(started)}`,
    );
    assert.equal(
      get(startedAnswer, 'scene'),
      'res://main.tscn',
      `a start that names no scene says which the project started in: ${textOf(started)}`,
    );
    // Under the Windows console build the run's own pid is a wrapper, so take the pid the game announced.
    game = asNumber(get(startedAnswer, 'runtime', 'pid'));
    await met.meet(game);
    const announced: unknown = JSON.parse(readFileSync(join(runtime, `runtime-${game}.json`), 'utf8'));
    assert.equal(
      get(announced, 'pid'),
      game,
      `the announcement read is the game's: ${JSON.stringify(announced)}`,
    );
    assert.equal(
      get(announced, 'editor_pid'),
      undefined,
      `a game this server started names no editor: ${JSON.stringify(announced)}`,
    );
    assert.equal(get(announced, 'addon_version'), '', JSON.stringify(announced));
    assert.equal(get(announced, 'addon_digest'), '', JSON.stringify(announced));
    const serverPid = first.child.pid;
    assert.ok(serverPid !== undefined, 'the server should have a pid');
    await killTheTree(serverPid);
    await delay(1_000);
    assert.ok(isAlive(game), `the run should outlive its server: pid ${game}`);
    rmSync(runRecordPath(project, runtime));

    second = new ServerProcess({ env });
    await second.initialize('regression-test');
    const unnamed = await second.request('tools/call', { name: 'editor_run', arguments: { op: 'stop' } });
    assert.match(
      textOf(unnamed) ?? '',
      new RegExp(`editor_run stop with pid ${game} ends it`),
      `a stop that cannot find the run names the number that would end it: ${textOf(unnamed)}`,
    );
    assert.ok(isAlive(game), 'and ends nothing');

    const stranger = bystander.pid ?? 0;
    assert.ok(stranger > 0, 'the fixture needs a process that is not a game');
    const refused = await second.request('tools/call', {
      name: 'editor_run',
      arguments: { op: 'stop', pid: stranger },
    });
    assert.match(
      textOf(refused) ?? '',
      new RegExp(`^pid ${stranger} is not a game announced for this project, so nothing was signalled`),
      `a number that is no game of this project is refused: ${textOf(refused)}`,
    );
    assert.ok(isAlive(stranger), 'and left alone');

    writeFileSync(
      join(runtime, `runtime-${stranger}.json`),
      JSON.stringify({
        protocol: RUNTIME_PROTOCOL,
        pid: stranger,
        port: 51_234,
        address: '127.0.0.1',
        project: { name: 'By number', path: project },
        addon_version: SERVER_VERSION,
        addon_digest: shippedRuntimeDigest(),
      }),
      'utf8',
    );
    const unlike = await second.request('tools/call', {
      name: 'editor_run',
      arguments: { op: 'stop', pid: stranger },
    });
    assert.match(
      textOf(unlike) ?? '',
      new RegExp(
        `^pid ${stranger} announced itself as a game of this project, but the operating system does not describe it as this project's engine run`,
      ),
      `an announced number whose process is not this project's engine is refused: ${textOf(unlike)}`,
    );
    assert.ok(isAlive(stranger), 'and left alone as well');

    const named = await second.request(
      'tools/call',
      { name: 'editor_run', arguments: { op: 'stop', pid: game } },
      ENGINE_CALL_TIMEOUT_MS,
    );
    const answer = parseTextContent(named);
    assert.equal(get(answer, 'stopped'), true, `the game's own number ends it: ${textOf(named)}`);
    assert.equal(get(answer, 'endedPid'), game, `and names it: ${textOf(named)}`);
    assert.match(
      text(get(answer, 'note')),
      /identified by its announcement and by its command line/,
      `and says what identified it: ${textOf(named)}`,
    );
    assert.equal(await met.gone(game, 10_000), true, `pid ${game} should be gone`);
  } finally {
    bystander.kill();
    await met.end();
    await first.stop().catch(() => undefined);
    await second?.stop();
    sweep(project);
    sweep(runtime);
  }
}

export async function testAStopByNumberReachesAnotherProjectsGameWithNoEditor(): Promise<void> {
  const godotPath = resolveGodotPath();
  if (!godotPath) {
    if (process.env['GDHARNESS_REQUIRE_GODOT']) {
      throw new Error('GDHARNESS_REQUIRE_GODOT is set and GODOT_PATH names no existing file.');
    }
    console.log('another project stopped by its number regression skipped (Godot not found)');
    return;
  }
  const project = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-other-number-'));
  const own = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-other-number-own-'));
  const runtime = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-other-number-runtime-'));
  const shared = {
    GODOT_PATH: godotPath,
    GDHARNESS_RUNTIME_DIR: runtime,
    [SLOT_COUNT_VARIABLE]: slotCountForEngines(2),
  };
  const first = new ServerProcess({ env: { ...shared, GDHARNESS_PROJECT: project } });
  let second: ServerProcess | null = null;
  const met = new MetProcesses();
  const start = { projectPath: project, op: 'start', headless: true, runtimeWaitMs: 30_000 };
  try {
    writeFileSync(
      join(own, 'project.godot'),
      '; Engine configuration file.\nconfig_version=5\n\n[application]\nconfig/name="Own"\n',
    );
    writeFileSync(
      join(project, 'project.godot'),
      '; Engine configuration file.\nconfig_version=5\n\n[application]\nconfig/name="Other number"\n' +
        'run/main_scene="res://main.tscn"\n\n[autoload]\n\n' +
        'GdharnessRuntime="*res://addons/gdharness_runtime/runtime_autoload.gd"\n',
    );
    writeFileSync(join(project, 'main.tscn'), '[gd_scene format=3]\n\n[node name="Main" type="Node"]\n');
    cpSync(
      join('src', 'godot', 'addons', 'gdharness_runtime'),
      join(project, 'addons', 'gdharness_runtime'),
      { recursive: true },
    );
    await first.initialize('regression-test');
    const started = await first.request(
      'tools/call',
      { name: 'editor_run', arguments: start },
      ENGINE_CALL_TIMEOUT_MS,
    );
    const game = asNumber(get(parseTextContent(started), 'runtime', 'pid'));
    await met.meet(game);
    const serverPid = first.child.pid;
    assert.ok(serverPid !== undefined, 'the server should have a pid');
    await killTheTree(serverPid);
    await delay(1_000);
    assert.ok(isAlive(game), `the run should outlive its server: pid ${game}`);
    rmSync(runRecordPath(project, runtime));

    const beside = new ServerProcess({ env: { ...shared, GDHARNESS_PROJECT: own } });
    second = beside;
    await beside.initialize('regression-test');
    const stop = async (args: Record<string, unknown>): ReturnType<ServerProcess['request']> =>
      await beside.request(
        'tools/call',
        { name: 'editor_run', arguments: { op: 'stop', ...args } },
        ENGINE_CALL_TIMEOUT_MS,
      );

    const unnamed = await stop({ projectPath: project });
    assert.ok(
      (textOf(unnamed) ?? '').includes(`editor_run stop with pid ${game} and projectPath ${project} ends it`),
      `a stop naming the project names the number and the project: ${textOf(unnamed)}`,
    );
    const ownOnly = await stop({ pid: game });
    assert.match(
      textOf(ownOnly) ?? '',
      new RegExp(`^pid ${game} is not a game announced for this project, so nothing was signalled`),
      `the number alone is looked for among this server's project's games: ${textOf(ownOnly)}`,
    );
    assert.ok(isAlive(game), 'and neither ended it');

    const again = await beside.request(
      'tools/call',
      { name: 'editor_run', arguments: start },
      ENGINE_CALL_TIMEOUT_MS,
    );
    const later = asNumber(get(parseTextContent(again), 'runtime', 'pid'));
    await met.meet(later);
    assert.ok(
      text(get(parseTextContent(again), 'message')).includes(
        `editor_run stop with pid ${game} and projectPath ${project} ends it and leaves this run going.`,
      ),
      `a start says the project's game was already running: ${textOf(again)}`,
    );

    const answer = parseTextContent(await stop({ pid: game, projectPath: project }));
    assert.deepEqual(
      [get(answer, 'stopped'), get(answer, 'endedPid')],
      [true, game],
      `the number with its project ends the game: ${JSON.stringify(answer)}`,
    );
    assert.equal(await met.gone(game, 10_000), true, `pid ${game} should be gone`);
    assert.ok(isAlive(later), 'and the run started here goes on');
    const held = parseTextContent(await stop({ projectPath: project }));
    assert.equal(get(held, 'stopped'), true, `the run held here stops as before: ${JSON.stringify(held)}`);
    assert.equal(await met.gone(later, 10_000), true, `pid ${later} should be gone`);
  } finally {
    await met.end();
    await first.stop().catch(() => undefined);
    await second?.stop();
    sweep(project);
    sweep(own);
    sweep(runtime);
  }
}

export async function testAStopByNumberNamingAnotherProjectSaysWhoseGameItIs(): Promise<void> {
  const root = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-number-names-'));
  const projectOf = (name: string): string => {
    const dir = join(root, name);
    mkdirSync(dir);
    writeFileSync(
      join(dir, 'project.godot'),
      `; Engine configuration file.\nconfig_version=5\n\n[application]\nconfig/name="${name}"\n`,
    );
    return dir;
  };
  const here = projectOf('here');
  const there = projectOf('there');
  const games: ChildProcess[] = [];
  const cases = [
    { label: 'no editor', own: here, editor: undefined },
    { label: 'an editor of the game', own: here, editor: here },
    { label: 'an editor and no project of its own', own: undefined, editor: here },
  ];
  try {
    for (const one of cases) {
      const runtimeDir = mkdtempSync(join(root, 'runtime-'));
      const game = spawnHidden(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });
      games.push(game);
      const pid = game.pid ?? 0;
      assert.ok(pid > 0, 'the fixture needs a stand-in game');
      writeFileSync(
        join(runtimeDir, `runtime-${pid}.json`),
        JSON.stringify({
          protocol: RUNTIME_PROTOCOL,
          pid,
          port: 51_997,
          address: '127.0.0.1',
          project: { name: 'Stand-in', path: here },
          addon_version: SERVER_VERSION,
          addon_digest: shippedRuntimeDigest(),
        }),
        'utf8',
      );
      const port = await reservePort();
      const server = new ServerProcess({
        env: {
          GDHARNESS_BRIDGE_PORT: String(port),
          GDHARNESS_RUNTIME_DIR: runtimeDir,
          ...(one.own === undefined ? {} : { GDHARNESS_PROJECT: one.own }),
        },
      });
      let socket: WebSocket | null = null;
      try {
        await server.initialize('regression-test');
        if (one.editor !== undefined) {
          const editor = one.editor;
          socket = new WebSocket(`ws://127.0.0.1:${port}/godot`, bridgeKeyHeaders(one.own ?? editor, port));
          const open = socket;
          await new Promise<void>((settle, reject) => {
            open.once('open', () => {
              settle();
            });
            open.once('error', reject);
          });
          open.on('message', (raw: Buffer) => {
            const message = asObject(JSON.parse(String(raw)) as unknown);
            if (message['type'] === 'tool_invoke') {
              open.send(
                JSON.stringify({
                  type: 'tool_result',
                  id: message['id'],
                  success: true,
                  result: { ok: true, playing: false },
                }),
              );
            }
          });
          open.send(JSON.stringify(greeting(editor)));
          let greeted = false;
          for (let waited = 0; waited < 10_000 && !greeted; waited += 100) {
            await delay(100);
            const seen = parseTextContent(
              await server.request('tools/call', { name: 'editor_status', arguments: {} }),
            );
            greeted = text(get(seen, 'editor', 'projectPath')) === editor;
          }
          assert.ok(greeted, `${one.label}: the editor should have been greeted`);
        }
        const answer = await server.request(
          'tools/call',
          { name: 'editor_run', arguments: { op: 'stop', pid, projectPath: there } },
          60_000,
        );
        assert.equal(
          textOf(answer),
          `pid ${pid} is a game of ${here}, and this call names ${there}, so nothing was signalled. Stop it with editor_run stop and that pid, without projectPath or with projectPath ${here}.`,
          one.label,
        );
        assert.ok(isAlive(pid), `${one.label}: and the game was left alone`);
      } finally {
        socket?.terminate();
        await server.stop();
      }
    }
  } finally {
    for (const game of games) {
      game.kill();
    }
    await delay(500);
    rmSync(root, { recursive: true, force: true });
  }
}

export async function testAStopByNumberEndsItsRunWhenItsAnnouncementNamesAnothers(): Promise<void> {
  const root = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-own-number-'));
  const runtimeDir = join(root, 'runtime');
  mkdirSync(runtimeDir);
  const projectOf = (name: string): string => {
    const dir = join(root, name);
    mkdirSync(dir);
    writeFileSync(
      join(dir, 'project.godot'),
      `; Engine configuration file.\nconfig_version=5\n\n[application]\nconfig/name="${name}"\n`,
    );
    return dir;
  };
  const first = projectOf('first');
  const second = projectOf('second');
  const source = join(root, 'build.ts');
  const build = join(root, process.platform === 'win32' ? 'build.exe' : 'build');
  writeFileSync(source, 'setTimeout(() => {}, 120_000);\n');
  const built = spawnSyncHidden(process.execPath, ['build', '--compile', source, '--outfile', build], {
    encoding: 'utf8',
  });
  assert.equal(built.status, 0, `the stand-in build is compiled: ${built.stderr}`);
  const server = new ServerProcess({
    env: { GODOT_PATH: standInEngine(), GDHARNESS_PROJECT: first, GDHARNESS_RUNTIME_DIR: runtimeDir },
  });
  const met = new MetProcesses();
  try {
    await server.initialize('regression-test');
    const run = async (args: Record<string, unknown>): Promise<string> =>
      textOf(await server.request('tools/call', { name: 'editor_run', arguments: args })) ?? '';
    const start = async (projectPath: string): Promise<number> => {
      const said = await run({
        op: 'start',
        projectPath,
        executable: build,
        headless: true,
        runtimeWaitMs: 0,
      });
      const pid = asNumber(get(jsonOf(said, 'editor_run start'), 'pid'));
      await met.meet(pid);
      return pid;
    };
    const asked = await start(first);
    const other = await start(second);
    writeFileSync(
      join(runtimeDir, `runtime-${asked}.json`),
      JSON.stringify({
        protocol: RUNTIME_PROTOCOL,
        pid: asked,
        port: 51_998,
        address: '127.0.0.1',
        project: { name: 'second', path: second },
        addon_version: SERVER_VERSION,
        addon_digest: shippedRuntimeDigest(),
      }),
      'utf8',
    );

    assert.equal(
      await run({ op: 'stop', pid: asked, projectPath: second, graceful: false }),
      `The run this server holds is of ${first}, not ${second}, so nothing was stopped. A run of ${second} is held by the server that started it, in that project's own session.`,
    );
    assert.ok(isAlive(asked) && isAlive(other), 'a refused stop ends neither run');
    const stopped = jsonOf(
      await run({ op: 'stop', pid: asked, projectPath: first, graceful: false }),
      'editor_run stop',
    );
    assert.deepEqual(
      [get(stopped, 'stopped'), get(stopped, 'endedPid')],
      [true, asked],
      JSON.stringify(stopped),
    );
    assert.equal(await met.gone(asked, 10_000), true, `pid ${asked} should be gone`);
    assert.ok(isAlive(other), 'and the other run goes on');
  } finally {
    await met.end();
    await server.stop();
    sweep(root);
  }
}
