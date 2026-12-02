import assert from 'node:assert/strict';
import { once } from 'node:events';
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import type { Server } from 'node:net';
import { createConnection, createServer, type Socket } from 'node:net';
import { tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { helperFailure, helperStep } from '../../src/desktop.js';
import { versionPrinted } from '../../src/engine-launch.js';
import { SLOT_COUNT_VARIABLE } from '../../src/engine-slots.js';
import { GodotLocator } from '../../src/godot-path.js';
import { mainCheckoutOf, recordedEnginePath, worktreeCheckoutsOf } from '../../src/harnesses.js';
import { isSameDirectory } from '../../src/paths.js';
import { VERSION_MARKER } from '../../src/project-scan.js';
import { runRecordPath } from '../../src/run-record.js';
import type { RuntimeEndpoint } from '../../src/runtime-client.js';
import {
  announcedSince,
  chooseRuntime,
  notSent,
  RUNTIME_PROTOCOL,
  runtimeRequest,
} from '../../src/runtime-client.js';
import { runtimeDirectory } from '../../src/runtime-directories.js';
import { SERVER_VERSION } from '../../src/server-version.js';
import {
  installAddons,
  RUNTIME_AUTOLOAD,
  RUNTIME_SCRIPT,
  shippedRuntimeDigest,
  worktreeAddonVersion,
} from '../../src/setup.js';
import type { ChildProcess } from '../../src/spawn.js';
import { runHidden, spawnHidden } from '../../src/spawn.js';
import { asArray, asNumber, get, text } from '../support/json.js';
import { parseTextContent, textOf } from '../support/json-rpc.js';
import { MetProcesses } from '../support/met.js';
import { portOf } from '../support/regression/fake-language-server.js';
import { jsonOf } from '../support/regression/other-project-editor.js';
import { ENGINE_CALL_TIMEOUT_MS, stopItsRun } from '../support/regression/played-games.js';
import { standInEngine, withAPlayingEditor } from '../support/regression/playing-editor.js';
import { resolveGodotPath } from '../support/regression/scene-projects.js';
import { withStdioServer } from '../support/regression/stdio-server.js';
import { delay } from '../support/regression/waiting.js';
import { listenOnAReservedPort, reservePort, ServerProcess } from '../support/server.js';
import { slotCountForEngines } from '../support/slots.js';
import { sweep } from '../support/sweep.js';

/** The environment with any runtime-directory override taken out, to find the shared default. */
function withoutRuntimeDir(variables: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const copy = { ...variables };
  delete copy['GDHARNESS_RUNTIME_DIR'];
  return copy;
}

/**
 * A relative GODOT_PATH is made whole against the directory the server runs in.
 *
 * Reported from a downstream lane: `gdharness test` with `GODOT_PATH=.tools/godot/godot_console.exe`
 * said only that the engine exited 1, since the windowed engine is started by the desktop helper,
 * which runs elsewhere, so the relative path named nothing there. The helper's own message, which
 * said so, reached only a file in the run directory, and is read back here as it was written.
 */
export async function testARelativeEnginePathIsMadeWhole(): Promise<void> {
  const before = process.env['GODOT_PATH'];
  const directory = process.cwd();
  const scratch = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-relative-engine-'));
  try {
    process.env['GODOT_PATH'] = join('nowhere', 'godot.exe');
    const missing = await new GodotLocator().find();
    assert.deepEqual(
      missing,
      { ok: false, named: resolve('nowhere', 'godot.exe'), reason: 'does not exist' },
      'a relative path that names nothing is named whole',
    );
    if (before === undefined || before === '') {
      console.log('relative engine path case skipped past the refusal: no GODOT_PATH');
    } else {
      process.chdir(dirname(resolve(before)));
      process.env['GODOT_PATH'] = basename(before);
      const version = versionPrinted((await runHidden(resolve(before), ['--version'])).stdout);
      assert.notEqual(version, null, 'the engine prints a version');
      const found = await new GodotLocator().find();
      assert.deepEqual(
        found,
        { ok: true, path: resolve(before), version },
        'an engine named relatively is found whole',
      );
      // Setup writes the path it found into the harness config, so an absolute one comes back as
      // written: resolving it respelt D:/ as D:\ and rewrote a config nobody had asked to change.
      const forward = resolve(before).replaceAll('\\', '/');
      process.env['GODOT_PATH'] = forward;
      assert.deepEqual(
        await new GodotLocator().find(),
        { ok: true, path: forward, version },
        'an absolute engine path is kept as written',
      );
    }

    const written = join(scratch, 'error');
    assert.equal(helperFailure(written), null, 'no file is no failure');
    writeFileSync(written, '  \n');
    assert.equal(helperFailure(written), null, 'nor is an empty one');
    writeFileSync(written, 'Exception calling "Run": CreateProcessW godot.exe\r\n');
    assert.equal(helperFailure(written), 'Exception calling "Run": CreateProcessW godot.exe');
    const step = join(scratch, 'step');
    assert.equal(helperStep(step), 'the helper had not begun', 'no step is no start');
    writeFileSync(step, 'creating the gdharness desktop');
    assert.equal(helperStep(step), 'the helper was creating the gdharness desktop');
  } finally {
    process.chdir(directory);
    if (before === undefined) {
      delete process.env['GODOT_PATH'];
    } else {
      process.env['GODOT_PATH'] = before;
    }
    sweep(scratch);
  }
}

/**
 * A project in a git worktree finds the engine its main checkout's config names.
 *
 * Reported from game-b: `upgrade` in a worktree refused for want of an engine, because the engine
 * is vendored, untracked, under the main checkout, and so is the config naming it. The layout is
 * built as git builds it, with the project a directory below the repository root on both sides,
 * so the relative path is carried across. The main checkout itself, a bare repository and a main
 * checkout without the project each answer null, and so does a worktree whose pointer is relative.
 */
export function testAWorktreeFindsItsMainCheckoutsEngine(): void {
  const root = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-worktree-'));
  try {
    const engine = join(root, 'main', '.tools', 'godot.exe');
    mkdirSync(dirname(engine), { recursive: true });
    writeFileSync(engine, '');
    const entry = join(root, 'main', '.git', 'worktrees', 'next');
    mkdirSync(entry, { recursive: true });
    writeFileSync(join(entry, 'commondir'), '../..\n');
    for (const checkout of ['main', 'next']) {
      mkdirSync(join(root, checkout, 'game'), { recursive: true });
      writeFileSync(join(root, checkout, 'game', 'project.godot'), 'config_version=5\n');
    }
    writeFileSync(
      join(root, 'main', 'game', '.mcp.json'),
      JSON.stringify({ mcpServers: { gdharness: { command: 'npx', env: { GODOT_PATH: engine } } } }),
    );
    const worktree = join(root, 'next', 'game');
    writeFileSync(join(root, 'next', '.git'), `gitdir: ${entry.replaceAll('\\', '/')}\n`);

    assert.equal(recordedEnginePath(worktree), null, 'the worktree names no engine of its own');
    const mainCheckout = mainCheckoutOf(worktree);
    assert.ok(
      mainCheckout !== null && isSameDirectory(mainCheckout, join(root, 'main', 'game')),
      `the main checkout: ${mainCheckout}`,
    );
    assert.equal(recordedEnginePath(mainCheckout), engine, "and its config's engine is the one found");
    const forward = engine.replaceAll('\\', '/');
    writeFileSync(
      join(root, 'main', 'game', '.mcp.json'),
      JSON.stringify({ mcpServers: { gdharness: { command: 'npx', env: { GODOT_PATH: forward } } } }),
    );
    assert.equal(recordedEnginePath(mainCheckout), forward, 'an absolute engine path is read as written');
    writeFileSync(
      join(root, 'main', 'game', '.mcp.json'),
      JSON.stringify({
        mcpServers: { gdharness: { command: 'npx', env: { GODOT_PATH: '../.tools/godot.exe' } } },
      }),
    );
    assert.equal(
      recordedEnginePath(mainCheckout),
      engine,
      'a relative engine path is read from the project, made whole',
    );
    assert.equal(recordedEnginePath(worktree), null, 'and still names nothing from the worktree');

    writeFileSync(join(root, 'next', '.git'), 'gitdir: ../main/.git/worktrees/next\n');
    const relativeMain = mainCheckoutOf(worktree);
    assert.ok(
      relativeMain !== null && isSameDirectory(relativeMain, join(root, 'main', 'game')),
      `a relative pointer is read from the worktree: ${relativeMain}`,
    );

    assert.equal(mainCheckoutOf(join(root, 'main', 'game')), null, 'the main checkout is no worktree');

    // The other way round: the main checkout finds the project in each of its worktrees, from the
    // gitdir git writes under the entry, absolute or relative to it.
    writeFileSync(join(entry, 'gitdir'), `${join(root, 'next', '.git').replaceAll('\\', '/')}\n`);
    const absolute = worktreeCheckoutsOf(join(root, 'main', 'game'));
    assert.ok(
      absolute.length === 1 && isSameDirectory(absolute[0] ?? '', worktree),
      `the main checkout names its worktree's project: ${JSON.stringify(absolute)}`,
    );
    writeFileSync(join(entry, 'gitdir'), '../../../../next/.git\n');
    const relativeOnes = worktreeCheckoutsOf(join(root, 'main', 'game'));
    assert.ok(
      relativeOnes.length === 1 && isSameDirectory(relativeOnes[0] ?? '', worktree),
      `and from a relative gitdir: ${JSON.stringify(relativeOnes)}`,
    );
    assert.deepEqual(worktreeCheckoutsOf(worktree), [], 'a worktree lists none of its own');
    rmSync(join(root, 'next', 'game', 'project.godot'));
    assert.deepEqual(worktreeCheckoutsOf(join(root, 'main', 'game')), [], 'nor one without the project');
    writeFileSync(join(root, 'next', 'game', 'project.godot'), 'config_version=5\n');
    rmSync(join(root, 'main', 'game', 'project.godot'));
    assert.equal(mainCheckoutOf(worktree), null, 'a main checkout without the project');
    writeFileSync(join(root, 'main', 'game', 'project.godot'), 'config_version=5\n');
    writeFileSync(join(entry, 'commondir'), '../../../bare.git\n');
    assert.equal(mainCheckoutOf(worktree), null, 'a bare repository has no checkout');

    // What an upgrade names a lagging worktree by. A worktree removed as the upgrade ran failed it
    // with ENOENT on its project.godot, after the upgrade had finished its own project.
    const addon = join(worktree, 'addons', 'gdharness_editor');
    mkdirSync(addon, { recursive: true });
    assert.equal(worktreeAddonVersion(worktree), null, 'an addon with no marker');
    writeFileSync(join(addon, VERSION_MARKER), '1.2.3\n');
    assert.equal(worktreeAddonVersion(worktree), '1.2.3', 'the marked version');
    // Part way through its removal, as git takes the files out one by one.
    rmSync(join(worktree, 'project.godot'));
    assert.equal(worktreeAddonVersion(worktree), undefined, 'a worktree being removed reads as none');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

/**
 * A game says which runtime addon it loaded, as its markers said when it started.
 *
 * Read once at start: an upgrade rewrites the markers under a running game whose code stays what it
 * loaded, so a later read would call old code current. The marker is rewritten mid-run here and
 * the status has to go on naming what the game started with. The game is this project's own, so
 * nothing about the rest of the answer depends on the addon being stale.
 */
export async function testAGameSaysWhichRuntimeAddonItLoaded(): Promise<void> {
  const godotPath = resolveGodotPath();
  if (!godotPath) {
    if (process.env['GDHARNESS_REQUIRE_GODOT']) {
      throw new Error('GDHARNESS_REQUIRE_GODOT is set and GODOT_PATH names no existing file.');
    }
    console.log('runtime addon version regression skipped (Godot not found)');
    return;
  }
  const project = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-runtime-loaded-'));
  const runtime = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-runtime-loaded-rt-'));
  const server = new ServerProcess({
    env: { GODOT_PATH: godotPath, GDHARNESS_PROJECT: project, GDHARNESS_RUNTIME_DIR: runtime },
  });
  let game = 0;
  const met = new MetProcesses();
  try {
    writeFileSync(
      join(project, 'project.godot'),
      '; Engine configuration file.\nconfig_version=5\n\n[application]\nconfig/name="Loaded"\n' +
        'run/main_scene="res://main.tscn"\n\n[autoload]\n\n' +
        'GdharnessRuntime="*res://addons/gdharness_runtime/runtime_autoload.gd"\n',
    );
    writeFileSync(join(project, 'main.tscn'), '[gd_scene format=3]\n\n[node name="Main" type="Node"]\n');
    installAddons(project);
    await server.initialize('regression-test');
    const started = await server.request(
      'tools/call',
      {
        name: 'editor_run',
        arguments: { projectPath: project, op: 'start', headless: true, runtimeWaitMs: 30_000 },
      },
      ENGINE_CALL_TIMEOUT_MS,
    );
    assert.equal(
      get(parseTextContent(started), 'runtime', 'listening'),
      true,
      `the game should have announced its runtime: ${textOf(started)}`,
    );
    game = asNumber(get(parseTextContent(started), 'runtime', 'pid'));
    await met.meet(game);
    const announced: unknown = JSON.parse(readFileSync(join(runtime, `runtime-${game}.json`), 'utf8'));
    assert.equal(get(announced, 'addon_version'), SERVER_VERSION, JSON.stringify(announced));
    assert.equal(get(announced, 'addon_digest'), shippedRuntimeDigest(), JSON.stringify(announced));

    writeFileSync(join(project, 'addons', 'gdharness_runtime', '.gdharness-version'), '0.0.1\n');
    const status = parseTextContent(
      await server.request('tools/call', { name: 'editor_status', arguments: {} }),
    );
    const entry = asArray(get(status, 'game', 'runtimes')).find((one) => get(one, 'pid') === game);
    assert.equal(get(entry, 'addonVersion'), SERVER_VERSION, `named as it started: ${JSON.stringify(entry)}`);
    assert.equal(get(entry, 'addonIsStale'), false, JSON.stringify(entry));
    assert.equal(get(entry, 'staleNote'), undefined, JSON.stringify(entry));
    const tree = parseTextContent(
      await server.request('tools/call', { name: 'runtime_inspect', arguments: { depth: 1 } }),
    );
    assert.equal(get(tree, 'type'), 'tree', JSON.stringify(tree));
    assert.equal(
      get(tree, 'addonIsStale'),
      undefined,
      `a current game's answer is left alone: ${JSON.stringify(tree)}`,
    );
    await stopItsRun(server);
  } finally {
    await met.end();
    await server.stop();
    sweep(project);
    sweep(runtime);
  }
}

/**
 * A game whose first line is not a welcome does not speak this protocol, whatever follows.
 *
 * The welcome is how a game says which protocol it speaks, so a game that opens with anything else
 * is refused before its answer is read. The stand-in answers the request at once and well, so the
 * only thing wrong with it is the missing welcome. One that sends the welcome first is the
 * positive, answered with what it said.
 */
export async function testAGameThatDoesNotWelcomeIsRefused(): Promise<void> {
  const answering = (welcomes: boolean) =>
    createServer((socket) => {
      socket.setEncoding('utf8');
      if (welcomes) {
        socket.write(`${JSON.stringify({ type: 'welcome', protocol: RUNTIME_PROTOCOL })}\n`);
      }
      let buffered = '';
      socket.on('data', (chunk: string) => {
        buffered += chunk;
        for (let at = buffered.indexOf('\n'); at !== -1; at = buffered.indexOf('\n')) {
          const asked: unknown = JSON.parse(buffered.slice(0, at));
          buffered = buffered.slice(at + 1);
          socket.write(
            `${JSON.stringify({ id: get(asked, 'id'), type: 'pong', protocol: RUNTIME_PROTOCOL })}\n`,
          );
        }
      });
      socket.on('error', () => {});
    });
  const ask = async (welcomes: boolean): Promise<unknown> => {
    const game = answering(welcomes);
    try {
      await listenOnAReservedPort(game);
      const endpoint: RuntimeEndpoint = {
        pid: process.pid,
        port: portOf(game),
        address: '127.0.0.1',
        project: { name: 'Unwelcoming', path: tmpdir() },
        file: join(tmpdir(), `runtime-${process.pid}.json`),
        addon: { version: SERVER_VERSION, digest: shippedRuntimeDigest() },
      };
      return await runtimeRequest(endpoint, 'ping', {}, 5_000);
    } finally {
      await new Promise<void>((done) => {
        game.close(() => {
          done();
        });
      });
    }
  };

  const welcomed = await ask(true);
  assert.equal(get(welcomed, 'ok'), true, `a game that welcomes is answered: ${JSON.stringify(welcomed)}`);
  const unwelcomed = await ask(false);
  assert.equal(get(unwelcomed, 'ok'), false, JSON.stringify(unwelcomed));
  assert.equal(get(unwelcomed, 'reason'), 'protocol', JSON.stringify(unwelcomed));
  assert.match(
    text(get(unwelcomed, 'message')),
    new RegExp(`speaks runtime protocol unknown and this server speaks ${RUNTIME_PROTOCOL}\\. Reinstall`),
    JSON.stringify(unwelcomed),
  );
}

/**
 * A game whose welcome names another protocol, or none, is refused with what it said it speaks.
 *
 * The stand-in answers every request well, so the only thing wrong with it is its welcome. The one
 * that welcomes with this server's protocol is the positive, answered with what it said.
 */
export async function testAGameWelcomingAnotherProtocolIsRefused(): Promise<void> {
  const ask = async (welcome: Record<string, unknown>): Promise<unknown> => {
    const game = createServer((socket) => {
      socket.setEncoding('utf8');
      socket.write(`${JSON.stringify(welcome)}\n`);
      let buffered = '';
      socket.on('data', (chunk: string) => {
        buffered += chunk;
        for (let at = buffered.indexOf('\n'); at !== -1; at = buffered.indexOf('\n')) {
          const asked: unknown = JSON.parse(buffered.slice(0, at));
          buffered = buffered.slice(at + 1);
          socket.write(`${JSON.stringify({ id: get(asked, 'id'), type: 'pong' })}\n`);
        }
      });
      socket.on('error', () => {});
    });
    try {
      await listenOnAReservedPort(game);
      const endpoint: RuntimeEndpoint = {
        pid: process.pid,
        port: portOf(game),
        address: '127.0.0.1',
        project: { name: 'Welcoming', path: tmpdir() },
        file: join(tmpdir(), `runtime-${process.pid}.json`),
        addon: { version: SERVER_VERSION, digest: shippedRuntimeDigest() },
      };
      return await runtimeRequest(endpoint, 'ping', {}, 5_000);
    } finally {
      await new Promise<void>((done) => {
        game.close(() => {
          done();
        });
      });
    }
  };

  const spoken = RUNTIME_PROTOCOL + 1;
  const matching = await ask({ type: 'welcome', protocol: RUNTIME_PROTOCOL });
  assert.equal(
    get(matching, 'ok'),
    true,
    `a game welcoming in this protocol is answered: ${JSON.stringify(matching)}`,
  );
  const other = await ask({ type: 'welcome', protocol: spoken });
  assert.equal(get(other, 'ok'), false, JSON.stringify(other));
  assert.equal(get(other, 'reason'), 'protocol', JSON.stringify(other));
  assert.match(
    text(get(other, 'message')),
    new RegExp(
      `speaks runtime protocol ${spoken} and this server speaks ${RUNTIME_PROTOCOL}\\. Reinstall the runtime addon into the project\\.$`,
    ),
    JSON.stringify(other),
  );
  const silent = await ask({ type: 'welcome' });
  assert.equal(get(silent, 'reason'), 'protocol', JSON.stringify(silent));
  assert.match(
    text(get(silent, 'message')),
    new RegExp(`speaks runtime protocol unknown and this server speaks ${RUNTIME_PROTOCOL}\\. Reinstall`),
    JSON.stringify(silent),
  );
}

/**
 * A game that binds every interface is reached on loopback.
 *
 * The announcement names the address the game bound, and a project may set that to every interface.
 * Dialled as written, `*` is no host and Windows refuses `0.0.0.0`, so a listening game was answered
 * "may still be starting", which waiting never changes. Each wildcard gets a fake game bound the way
 * it says, and the status has to reach it. `::` needs IPv6, which some runners lack. That variant
 * says so and is left out there, and the other two hold everywhere.
 */
export async function testAGameOnEveryInterfaceIsReached(): Promise<void> {
  const project = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-every-interface-'));
  writeFileSync(join(project, 'project.godot'), 'config_version=5\n');
  for (const [announced, bound] of [
    ['*', '0.0.0.0'],
    ['0.0.0.0', '0.0.0.0'],
    ['::', '::'],
  ] as const) {
    const runtimeDir = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-every-interface-rt-'));
    const answering = createServer((socket) => {
      socket.setEncoding('utf8');
      socket.write(`${JSON.stringify({ type: 'welcome', protocol: RUNTIME_PROTOCOL })}\n`);
      let buffered = '';
      socket.on('data', (chunk: string) => {
        buffered += chunk;
        for (let at = buffered.indexOf('\n'); at !== -1; at = buffered.indexOf('\n')) {
          const asked: unknown = JSON.parse(buffered.slice(0, at));
          buffered = buffered.slice(at + 1);
          socket.write(`${JSON.stringify({ id: get(asked, 'id'), type: 'pong' })}\n`);
        }
      });
      socket.on('error', () => {});
    });
    const holder = spawnHidden(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });
    const server = new ServerProcess({
      env: { GDHARNESS_PROJECT: project, GDHARNESS_RUNTIME_DIR: runtimeDir },
    });
    try {
      const up = await listenOnAReservedPort(answering, bound).then(
        () => null,
        (error: unknown) => (error instanceof Error ? error : new Error(String(error))),
      );
      if (up !== null) {
        assert.equal(announced, '::', `binding ${bound} should work on every runner: ${up.message}`);
        console.log(
          `every interface regression: ${bound} left out, since this machine cannot bind it (${up.message})`,
        );
        continue;
      }
      const pid = holder.pid ?? 0;
      writeFileSync(
        join(runtimeDir, `runtime-${pid}.json`),
        JSON.stringify({
          protocol: RUNTIME_PROTOCOL,
          pid,
          port: portOf(answering),
          address: announced,
          project: { name: basename(project), path: project },
          addon_version: SERVER_VERSION,
          addon_digest: shippedRuntimeDigest(),
        }),
        'utf8',
      );
      await server.initialize('regression-test');
      const status = parseTextContent(
        await server.request('tools/call', { name: 'editor_status', arguments: {} }),
      );
      const listed = asArray(get(status, 'game', 'runtimes'));
      assert.equal(get(listed[0], 'pid'), pid, JSON.stringify(status));
      assert.equal(
        get(listed[0], 'reachable'),
        true,
        `a game announced at ${announced} is reached: ${JSON.stringify(get(status, 'game'))}`,
      );
    } finally {
      await server.stop();
      holder.kill();
      await new Promise<void>((closed) => {
        answering.close(() => {
          closed();
        });
      });
      sweep(runtimeDir);
    }
  }
  sweep(project);
}

/**
 * Calls sent together to one game wait their turn rather than overflow its queue.
 *
 * Reported from game-a as #1152: fourteen runtime_inspect reads sent at once lost four
 * to ECONNREFUSED, worded as a game starting or stopping. The engine queues eight connections a game
 * has not taken and refuses the rest, and the game took one a frame. The fake game takes every
 * connection at once, so it cannot refuse. What it records is the property the fix holds, how many
 * of this server's connections were waiting for their welcome at the same moment, which it sends a
 * frame late. Then four slow calls the game has taken, which must not hold up a fifth, and a game
 * that takes nothing, where a call that never got a place is answered as never sent.
 */
export async function testCallsSentTogetherWaitTheirTurnAtTheGame(): Promise<void> {
  const project = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-call-burst-'));
  writeFileSync(join(project, 'project.godot'), 'config_version=5\n');
  const runtimeDir = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-call-burst-rt-'));
  const seen = { waiting: 0, mostWaiting: 0, answered: 0, slow: 0, taking: true };
  const game = createServer((socket) => {
    socket.setEncoding('utf8');
    socket.on('error', () => {});
    seen.waiting += 1;
    seen.mostWaiting = Math.max(seen.mostWaiting, seen.waiting);
    if (!seen.taking) {
      return;
    }
    // As the game does, nothing is read from a connection before it is taken and welcomed.
    setTimeout(() => {
      seen.waiting -= 1;
      socket.write(`${JSON.stringify({ type: 'welcome', protocol: RUNTIME_PROTOCOL })}\n`);
      let buffered = '';
      socket.on('data', (chunk: string) => {
        buffered += chunk;
        for (let at = buffered.indexOf('\n'); at !== -1; at = buffered.indexOf('\n')) {
          const asked: unknown = JSON.parse(buffered.slice(0, at));
          buffered = buffered.slice(at + 1);
          if (get(asked, 'params', 'property') === 'slow') {
            seen.slow += 1;
            continue;
          }
          seen.answered += 1;
          socket.write(`${JSON.stringify({ id: get(asked, 'id'), type: 'pong' })}\n`);
        }
      });
    }, 50);
  });
  const holder = spawnHidden(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });
  const server = new ServerProcess({
    env: {
      GDHARNESS_PROJECT: project,
      GDHARNESS_RUNTIME_DIR: runtimeDir,
      GDHARNESS_RUNTIME_TIMEOUT_MS: '2000',
    },
  });
  try {
    await listenOnAReservedPort(game, '127.0.0.1');
    const pid = holder.pid ?? 0;
    writeFileSync(
      join(runtimeDir, `runtime-${pid}.json`),
      JSON.stringify({
        protocol: RUNTIME_PROTOCOL,
        pid,
        port: portOf(game),
        address: '127.0.0.1',
        project: { name: basename(project), path: project },
        addon_version: SERVER_VERSION,
        addon_digest: shippedRuntimeDigest(),
      }),
      'utf8',
    );
    await server.initialize('regression-test');
    const read = async (property = 'day'): Promise<string> =>
      textOf(
        await server.request(
          'tools/call',
          { name: 'runtime_inspect', arguments: { op: 'property', nodePath: '/root/Main', property } },
          ENGINE_CALL_TIMEOUT_MS,
        ),
      ) ?? '';
    seen.mostWaiting = 0;
    const before = seen.answered;
    const burst = await Promise.all(Array.from({ length: 14 }, async () => await read()));
    assert.equal(
      seen.answered - before,
      14,
      `every call of the burst reached the game: ${burst.filter((one) => /ECONNREFUSED|not sent|did not answer/.test(one)).join(' | ')}`,
    );
    assert.ok(
      seen.mostWaiting <= 4,
      `no more than four of this server's connections waited for the game at once, not ${seen.mostWaiting}`,
    );

    // A call the game has taken holds no place while it runs, so four slow ones do not hold up a
    // fifth.
    const slow = Array.from({ length: 4 }, async () => await read('slow'));
    for (let waited = 0; seen.slow < 4 && waited < 10_000; waited += 20) {
      await delay(20);
    }
    assert.equal(seen.slow, 4, 'the game had taken all four slow calls');
    const answeredBefore = seen.answered;
    const beside = await read();
    assert.equal(
      seen.answered - answeredBefore,
      1,
      `a call beside four slow ones the game had taken was sent and answered: ${beside}`,
    );
    await Promise.all(slow);

    // A port refusing while the game's process lives is the game's queue full, which on Windows is
    // refused at once, so the call dials again until the game takes it. The listener is closed
    // without waiting for its connections, since the slow calls' are kept open for their answers.
    const port = portOf(game);
    game.close();
    const refusedFirst = read();
    await delay(300);
    await once(game.listen(port, '127.0.0.1'), 'listening');
    const throughTheRefusal = await refusedFirst;
    assert.doesNotMatch(throughTheRefusal, /refused|not sent|ECONNREFUSED/, throughTheRefusal);
    assert.equal(
      seen.answered - answeredBefore,
      2,
      `a call refused at first was answered: ${throughTheRefusal}`,
    );

    // macOS has held one dial to this closed port past the wait rather than refusing it, which is
    // answered as the dial it is: nothing was sent either way.
    game.close();
    const refusedThroughout = await read();
    assert.match(
      refusedThroughout,
      /The game \(.*\) is running but nothing answered on its port: it refused (all \d+ connections tried within 2000ms|(one connection|\d+ connections) and had not accepted the next when the wait ended, after 2000ms)\. Nothing listens there while a game is starting or shutting down, and the engine refuses connections while more are waiting for the game than the eight it queues, which several servers calling one game at once, or a long frame or a breakpoint holding it, can make it do\. Nothing was sent, so nothing ran\./,
      refusedThroughout,
    );
    await once(game.listen(port, '127.0.0.1'), 'listening');

    // A game in one long frame takes nothing, so the first four wait out their turn in its queue and
    // the fifth never gets a place.
    seen.taking = false;
    const held = await Promise.all(Array.from({ length: 5 }, async () => await read()));
    const neverSent = held.filter((one) => one.includes('was not sent to the game'));
    assert.equal(neverSent.length, 1, `one call never got a place: ${held.join(' | ')}`);
    assert.match(
      neverSent[0] ?? '',
      /'get_property' was not sent to the game \(.*\) within 2000ms: 4 connections from this server were already waiting for the game to take them, which it does between frames, so a long frame or a breakpoint holds them\. Nothing was sent, so nothing ran\./,
      neverSent[0] ?? '',
    );
  } finally {
    await server.stop();
    holder.kill();
    if (game.listening) {
      game.close();
    }
    sweep(runtimeDir);
    sweep(project);
  }
}

/**
 * A call whose connection the system holds, neither accepted nor refused, is answered as not sent.
 *
 * Godot's TCPServer queues eight connections a game has not taken. Past those Windows refuses a dial
 * at once, while Linux and macOS hold it unanswered, and a request is written only once its
 * connection is accepted, so a wait ending on a held dial has sent nothing. It was answered as a
 * request the game had and would run, with a requestId to read the reply by, and the dial was left
 * open to send it whenever the game took it. The listener is an engine that never takes a
 * connection, as a game in one long frame does, and its queue is filled before the call.
 */
export async function testACallTheSystemHoldsIsNotSent(): Promise<void> {
  const godotPath = resolveGodotPath();
  if (!godotPath) {
    if (process.env['GDHARNESS_REQUIRE_GODOT']) {
      throw new Error('GDHARNESS_REQUIRE_GODOT is set and GODOT_PATH names no existing file.');
    }
    console.log('held dial regression skipped (Godot not found)');
    return;
  }
  const project = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-held-dial-'));
  const home = join(project, '.home');
  mkdirSync(home, { recursive: true });
  const runtimeDir = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-held-dial-rt-'));
  const port = await reservePort();
  writeFileSync(join(project, 'project.godot'), 'config_version=5\n');
  writeFileSync(
    join(project, 'hold.gd'),
    `extends SceneTree\n\nvar server := TCPServer.new()\n\n\nfunc _initialize() -> void:\n\tvar _listening: Error = server.listen(${port}, "127.0.0.1")\n`,
  );
  const engine = spawnHidden(godotPath, ['--headless', '--path', project, '-s', 'res://hold.gd'], {
    env: {
      ...process.env,
      HOME: home,
      USERPROFILE: home,
      APPDATA: home,
      LOCALAPPDATA: home,
      XDG_CONFIG_HOME: home,
      XDG_DATA_HOME: home,
      XDG_CACHE_HOME: home,
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  const printed: string[] = [];
  engine.stdout.on('data', (chunk: Buffer) => printed.push(String(chunk)));
  engine.stderr.on('data', (chunk: Buffer) => printed.push(String(chunk)));
  const queued: Socket[] = [];
  const server = new ServerProcess({
    env: {
      GDHARNESS_PROJECT: project,
      GDHARNESS_RUNTIME_DIR: runtimeDir,
      GDHARNESS_RUNTIME_TIMEOUT_MS: '2000',
    },
  });
  try {
    await fillTheQueueOfTheHoldingEngine(engine, port, queued, printed);
    await delay(500);
    const pid = engine.pid ?? 0;
    writeFileSync(
      join(runtimeDir, `runtime-${pid}.json`),
      JSON.stringify({
        protocol: RUNTIME_PROTOCOL,
        pid,
        port,
        address: '127.0.0.1',
        project: { name: basename(project), path: project },
        addon_version: SERVER_VERSION,
        addon_digest: shippedRuntimeDigest(),
      }),
      'utf8',
    );
    await server.initialize('regression-test');
    const answer =
      textOf(
        await server.request(
          'tools/call',
          { name: 'runtime_inspect', arguments: { op: 'property', nodePath: '/root/Main', property: 'day' } },
          ENGINE_CALL_TIMEOUT_MS,
        ),
      ) ?? '';
    // Windows refuses each dial and the server dials again 50ms later, so the wait can end between
    // two dials or during one, and the answer says which.
    assert.match(
      answer,
      process.platform === 'win32'
        ? /is running but nothing answered on its port: it refused (?:all \d+ connections tried within|\d+ connections and had not accepted the next when the wait ended, after) 2000ms\. .*Nothing was sent, so nothing ran\./
        : /'get_property' was not sent to the game \(.*\) within 2000ms: its port had not accepted the connection, which is how Linux and macOS hold one while the game's queue is full, .*Nothing was sent, so nothing ran\./,
      answer,
    );
    assert.doesNotMatch(answer, /requestId/, `nothing was sent, so there is no reply to read: ${answer}`);
  } finally {
    await server.stop();
    for (const socket of queued) {
      socket.destroy();
    }
    await endTheHoldingEngine(engine);
    sweep(runtimeDir);
    sweep(project);
  }
}

/** Dials the engine's port until it accepts, which says it is listening, and then past the eight it queues. */
async function fillTheQueueOfTheHoldingEngine(
  engine: ChildProcess,
  port: number,
  queued: Socket[],
  printed: readonly string[],
): Promise<void> {
  const dial = async (): Promise<Socket | null> =>
    await new Promise((settled) => {
      const socket = createConnection({ port, host: '127.0.0.1' });
      socket.once('connect', () => {
        settled(socket);
      });
      socket.once('error', () => {
        socket.destroy();
        settled(null);
      });
    });
  // The first connection accepted says the engine is listening, and stays as the first queued.
  for (const deadline = Date.now() + 60_000; queued.length === 0; ) {
    assert.ok(
      Date.now() < deadline && engine.exitCode === null,
      `the engine never listened on ${port}: ${printed.join('')}`,
    );
    const first = await dial();
    if (first === null) {
      await delay(100);
    } else {
      queued.push(first);
    }
  }
  for (let more = 0; more < 24; more += 1) {
    const socket = createConnection({ port, host: '127.0.0.1' });
    socket.on('error', () => {});
    queued.push(socket);
  }
}

/** Kills the engine that holds the port, if it still runs, and waits for it to go. */
async function endTheHoldingEngine(engine: ChildProcess): Promise<void> {
  if (engine.exitCode === null && engine.signalCode === null) {
    const gone = new Promise<void>((done) => {
      engine.once('exit', () => {
        done();
      });
    });
    engine.kill();
    await gone;
  }
}

/**
 * Every answer for a request the wait ended on before it reached the game. Only the engine legs
 * reach the held dial, and only a closed port that a system holds a dial to past refusing others
 * reaches both at once, which no fixture can arrange.
 */
export function testANotSentAnswerSaysWhatHeldIt(): void {
  const said = (refusals: number, dialling: boolean): string => {
    const reply = notSent('pid 7 on 127.0.0.1:9', 'get_property', 2000, refusals, dialling);
    return `${reply.reason}: ${reply.message}`;
  };
  const refusedTail =
    '. Nothing listens there while a game is starting or shutting down, and the engine refuses connections while more are waiting for the game than the eight it queues, which several servers calling one game at once, or a long frame or a breakpoint holding it, can make it do. Nothing was sent, so nothing ran.';
  const refused =
    'refused: The game (pid 7 on 127.0.0.1:9) is running but nothing answered on its port: it refused';
  assert.deepEqual(
    [said(0, false), said(0, true), said(1, false), said(3, false), said(1, true), said(3, true)],
    [
      "busy: 'get_property' was not sent to the game (pid 7 on 127.0.0.1:9) within 2000ms: 4 connections from this server were already waiting for the game to take them, which it does between frames, so a long frame or a breakpoint holds them. Nothing was sent, so nothing ran.",
      "busy: 'get_property' was not sent to the game (pid 7 on 127.0.0.1:9) within 2000ms: its port had not accepted the connection, which is how Linux and macOS hold one while the game's queue is full, as it is when the game has not taken the connections before it during a long frame or at a breakpoint. Nothing was sent, so nothing ran.",
      `${refused} the connection within 2000ms${refusedTail}`,
      `${refused} all 3 connections tried within 2000ms${refusedTail}`,
      `${refused} one connection and had not accepted the next when the wait ended, after 2000ms${refusedTail}`,
      `${refused} 3 connections and had not accepted the next when the wait ended, after 2000ms${refusedTail}`,
    ],
  );
}

/**
 * A capture the wait ran out on keeps its folder until the game has answered.
 *
 * Reported from game-a as #1150: a capture sent while the game ran a long simulation in one
 * frame answered the timeout, and the server took the capture's folder away while the request sat in
 * the game. When the frame ended the game saved into a folder that was gone, the engine printed an
 * error, and the run read clean: false for a game that had raised nothing. The fake game holds the
 * capture past the wait, then says whether the folder was there to save into.
 */
export async function testACaptureTheWaitRanOutOnKeepsItsFolder(): Promise<void> {
  const project = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-late-capture-'));
  writeFileSync(join(project, 'project.godot'), 'config_version=5\n');
  const runtimeDir = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-late-capture-rt-'));
  const saved: { into: string; folderWasThere: boolean | null } = { into: '', folderWasThere: null };
  let answered: () => void = () => {};
  const lateAnswer = new Promise<void>((settle) => {
    answered = settle;
  });
  const game = createServer((socket) => {
    socket.setEncoding('utf8');
    socket.write(`${JSON.stringify({ type: 'welcome', protocol: RUNTIME_PROTOCOL })}\n`);
    let buffered = '';
    socket.on('data', (chunk: string) => {
      buffered += chunk;
      for (let at = buffered.indexOf('\n'); at !== -1; at = buffered.indexOf('\n')) {
        const asked: unknown = JSON.parse(buffered.slice(0, at));
        buffered = buffered.slice(at + 1);
        if (get(asked, 'command') !== 'capture_screenshot') {
          socket.write(`${JSON.stringify({ id: get(asked, 'id'), type: 'pong' })}\n`);
          continue;
        }
        const path = text(get(asked, 'params', 'output_path'));
        setTimeout(() => {
          saved.into = path;
          saved.folderWasThere = existsSync(dirname(path));
          if (saved.folderWasThere) {
            writeFileSync(path, 'png');
          }
          socket.write(
            `${JSON.stringify({ id: get(asked, 'id'), type: 'screenshot_file', path, width: 1, height: 1, format: 'png' })}\n`,
          );
          answered();
        }, 1_500);
      }
    });
    socket.on('error', () => {});
  });
  const holder = spawnHidden(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });
  const server = new ServerProcess({
    env: {
      GDHARNESS_PROJECT: project,
      GDHARNESS_RUNTIME_DIR: runtimeDir,
      GDHARNESS_RUNTIME_TIMEOUT_MS: '500',
    },
  });
  try {
    await listenOnAReservedPort(game, '127.0.0.1');
    const pid = holder.pid ?? 0;
    writeFileSync(
      join(runtimeDir, `runtime-${pid}.json`),
      JSON.stringify({
        protocol: RUNTIME_PROTOCOL,
        pid,
        port: portOf(game),
        address: '127.0.0.1',
        project: { name: basename(project), path: project },
        addon_version: SERVER_VERSION,
        addon_digest: shippedRuntimeDigest(),
      }),
      'utf8',
    );
    await server.initialize('regression-test');
    const timedOut =
      textOf(
        await server.request('tools/call', { name: 'runtime_capture', arguments: { op: 'screenshot' } }),
      ) ?? '';
    assert.match(
      timedOut,
      /Nothing was cancelled: the game runs it when it gets to it, and what it answers then is not kept, so ask again once the game answers\./,
      timedOut,
    );
    await lateAnswer;
    assert.equal(
      saved.folderWasThere,
      true,
      `the folder outlived the wait, for the game to save into: ${saved.into}`,
    );
    let gone = false;
    for (let waited = 0; !gone && waited < 5_000; waited += 100) {
      await delay(100);
      gone = saved.into !== '' && !existsSync(dirname(saved.into));
    }
    assert.ok(gone, `and went once the game had answered: ${saved.into}`);
  } finally {
    await server.stop();
    holder.kill();
    await new Promise<void>((closed) => {
      game.close(() => {
        closed();
      });
    });
    sweep(runtimeDir);
    sweep(project);
  }
}

/**
 * The editor's capture is held to the same place rules as the game's: no picture back needs a place
 * to save, and the place may not be under a file. Both are refused before the editor is asked.
 */
export async function testAnEditorCaptureIsHeldToTheCapturePlaceRules(): Promise<void> {
  const project = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-editor-capture-place-'));
  const outside = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-editor-capture-out-'));
  writeFileSync(join(project, 'project.godot'), 'config_version=5\n');
  writeFileSync(join(outside, 'taken.png'), 'x');
  const server = new ServerProcess({ env: { GDHARNESS_PROJECT: project } });
  try {
    await server.initialize('regression-test');
    const said = async (args: Record<string, unknown>): Promise<string> =>
      textOf(
        await server.request('tools/call', {
          name: 'editor_capture',
          arguments: { projectPath: project, scenePath: 'sample.tscn', ...args },
        }),
      ) ?? '';
    assert.match(
      await said({ inline: false }),
      /^inline: false sends no picture back, so it needs outputPath to save one to\./,
    );
    assert.match(
      await said({ outputPath: join(outside, 'taken.png', 'view.png') }),
      /is a file, not a directory/,
    );
    assert.match(await said({ outputPath: join(outside, 'taken.png') }), /already exists/);
    assert.match(await said({ outputPath: join(project, 'view.png') }), /is inside the project/);
  } finally {
    await server.stop();
    sweep(project, outside);
  }
}

/**
 * A capture answers with the JPEG the game wrote beside its PNG when that is the smaller, and with
 * no picture at all when inline is false.
 *
 * Reported by the session looking into this machine's memory: runtime_capture answers were the
 * largest source of picture data in the downstream sessions, 324 MB over 1,317 captures in one
 * week-long session, and every picture an answer carries stays in the session's history for as long
 * as it lasts. The stand-in game writes the two files at sizes the case chooses, so the choice is
 * the server's alone: the smaller is sent, a JPEG named anywhere but beside the PNG is never read,
 * and inline false sends nothing and needs a place to save to.
 */
export async function testACaptureSendsTheSmallerPicture(): Promise<void> {
  const project = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-capture-size-'));
  writeFileSync(join(project, 'project.godot'), 'config_version=5\n');
  const runtimeDir = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-capture-size-rt-'));
  const outside = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-capture-size-out-'));
  const png = Buffer.alloc(2_000, 1);
  const smallJpeg = Buffer.alloc(500, 2);
  const elsewhere = join(outside, 'elsewhere.jpg');
  writeFileSync(elsewhere, Buffer.alloc(10, 3));
  // What the game writes beside the PNG for each capture it is asked for, in order.
  const jpegs: Array<{ bytes: Buffer | null; named: 'beside' | 'elsewhere' }> = [
    { bytes: smallJpeg, named: 'beside' },
    { bytes: Buffer.alloc(3_000, 4), named: 'beside' },
    { bytes: null, named: 'elsewhere' },
    { bytes: smallJpeg, named: 'beside' },
  ];
  let asked = 0;
  const game = createServer((socket) => {
    socket.setEncoding('utf8');
    socket.write(`${JSON.stringify({ type: 'welcome', protocol: RUNTIME_PROTOCOL })}\n`);
    let buffered = '';
    socket.on('data', (chunk: string) => {
      buffered += chunk;
      for (let at = buffered.indexOf('\n'); at !== -1; at = buffered.indexOf('\n')) {
        const request: unknown = JSON.parse(buffered.slice(0, at));
        buffered = buffered.slice(at + 1);
        if (get(request, 'command') !== 'capture_screenshot') {
          socket.write(`${JSON.stringify({ id: get(request, 'id'), type: 'pong' })}\n`);
          continue;
        }
        const jpeg = jpegs[asked] ?? { bytes: null, named: 'beside' };
        asked += 1;
        answerACaptureWithTwoFiles(socket, request, jpeg, png, elsewhere);
      }
    });
    socket.on('error', () => {});
  });
  const holder = spawnHidden(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });
  const server = new ServerProcess({
    env: { GDHARNESS_PROJECT: project, GDHARNESS_RUNTIME_DIR: runtimeDir },
  });
  try {
    await listenOnAReservedPort(game, '127.0.0.1');
    const pid = holder.pid ?? 0;
    writeFileSync(
      join(runtimeDir, `runtime-${pid}.json`),
      JSON.stringify({
        protocol: RUNTIME_PROTOCOL,
        pid,
        port: portOf(game),
        address: '127.0.0.1',
        project: { name: basename(project), path: project },
        addon_version: SERVER_VERSION,
        addon_digest: shippedRuntimeDigest(),
      }),
      'utf8',
    );
    await server.initialize('regression-test');
    const capture = async (args: Record<string, unknown>): Promise<{ text: string; image: unknown }> => {
      const answered = await server.request('tools/call', {
        name: 'runtime_capture',
        arguments: { op: 'screenshot', ...args },
      });
      return {
        text: textOf(answered) ?? '',
        image: asArray(get(answered, 'result', 'content')).find((chunk) => get(chunk, 'type') === 'image'),
      };
    };

    const smaller = await capture({});
    assert.deepEqual(
      [get(smaller.image, 'mimeType'), get(smaller.image, 'data')],
      ['image/jpeg', smallJpeg.toString('base64')],
      `the JPEG is sent when it is the smaller: ${smaller.text}`,
    );
    assert.match(smaller.text, /\. Sent as JPEG, 1 KB against the PNG's 2 KB$/, smaller.text);

    const larger = await capture({});
    assert.deepEqual(
      [get(larger.image, 'mimeType'), get(larger.image, 'data')],
      ['image/png', png.toString('base64')],
      `and the PNG when the JPEG is not: ${larger.text}`,
    );
    assert.doesNotMatch(larger.text, /Sent as JPEG/, larger.text);

    const misnamed = await capture({});
    assert.deepEqual(
      [get(misnamed.image, 'mimeType'), get(misnamed.image, 'data')],
      ['image/png', png.toString('base64')],
      `a JPEG named anywhere but beside the PNG is not read, however small: ${misnamed.text}`,
    );

    const refused = await capture({ inline: false });
    assert.match(refused.text, /^inline: false sends no picture back, so it needs outputPath/, refused.text);
    assert.equal(asked, 3, 'and the game was not asked for a capture nobody would get');

    const savedAt = join(outside, 'kept.png');
    const unsent = await capture({ inline: false, outputPath: savedAt });
    assert.equal(unsent.image, undefined, `inline false sends no picture: ${unsent.text}`);
    assert.match(
      unsent.text,
      new RegExp(
        `^Screenshot captured: 40x25 png\\. Saved to ${savedAt.replace(/[\\.]/g, '\\$&')}\\. Not sent, as inline: false asked$`,
      ),
      unsent.text,
    );
    assert.deepEqual(readFileSync(savedAt), png, 'and saves the lossless PNG where it was asked to');
  } finally {
    await server.stop();
    holder.kill();
    await new Promise<void>((closed) => {
      game.close(() => {
        closed();
      });
    });
    sweep(runtimeDir);
    sweep(project);
    sweep(outside);
  }
}

/** Writes the PNG, and the JPEG beside it when the game has one, then says where the capture is. */
function answerACaptureWithTwoFiles(
  socket: Socket,
  request: unknown,
  jpeg: { readonly bytes: Buffer | null; readonly named: 'beside' | 'elsewhere' },
  png: Buffer,
  elsewhere: string,
): void {
  const path = text(get(request, 'params', 'output_path'));
  writeFileSync(path, png);
  const beside = path.replace(/\.png$/, '.jpg');
  if (jpeg.bytes !== null) {
    writeFileSync(beside, jpeg.bytes);
  }
  socket.write(
    `${JSON.stringify({
      id: get(request, 'id'),
      type: 'screenshot_file',
      path,
      jpegPath: jpeg.named === 'beside' ? beside : elsewhere,
      width: 40,
      height: 25,
      format: 'png',
    })}\n`,
  );
}

/**
 * runtimeConnected is about this server's project, and another project's game is listed as such.
 *
 * Reported from game-b, whose server's editor_status said runtimeConnected true while the only
 * game up was game-a's. A runtime_* call on a server set up for a project reaches
 * that project's games unless another is named, so the flag told the caller a call would land that
 * would be refused. Two fake games that answer, one of each project: with only the other project's
 * announced the flag is false and the game is listed as not this project's, and with this
 * project's beside it the flag is true, which is the half that shows the flag reads games at all.
 */
export async function testRuntimeConnectedIsAboutThisProjectsGames(): Promise<void> {
  const mine = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-mine-'));
  const theirs = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-theirs-'));
  const runtimeDir = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-two-projects-rt-'));
  const listening: Server[] = [];
  const children: ChildProcess[] = [];
  const game = async (project: string, version = SERVER_VERSION): Promise<number> => {
    const answering = createServer((socket) => {
      socket.setEncoding('utf8');
      socket.write(`${JSON.stringify({ type: 'welcome', protocol: RUNTIME_PROTOCOL })}\n`);
      let buffered = '';
      socket.on('data', (chunk: string) => {
        buffered += chunk;
        for (let at = buffered.indexOf('\n'); at !== -1; at = buffered.indexOf('\n')) {
          const asked: unknown = JSON.parse(buffered.slice(0, at));
          buffered = buffered.slice(at + 1);
          socket.write(`${JSON.stringify({ id: get(asked, 'id'), type: 'pong' })}\n`);
        }
      });
      socket.on('error', () => {});
    });
    listening.push(answering);
    await listenOnAReservedPort(answering);
    // A live process for the announcement to name, since one naming a process that is gone is swept.
    const holder = spawnHidden(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });
    children.push(holder);
    const pid = holder.pid ?? 0;
    writeFileSync(
      join(runtimeDir, `runtime-${pid}.json`),
      JSON.stringify({
        protocol: RUNTIME_PROTOCOL,
        pid,
        port: portOf(answering),
        address: '127.0.0.1',
        project: { name: basename(project), path: project },
        addon_version: version,
        addon_digest:
          version === SERVER_VERSION ? shippedRuntimeDigest() : '0'.repeat(shippedRuntimeDigest().length),
      }),
      'utf8',
    );
    return pid;
  };
  const server = new ServerProcess({ env: { GDHARNESS_PROJECT: mine, GDHARNESS_RUNTIME_DIR: runtimeDir } });
  try {
    writeFileSync(join(mine, 'project.godot'), 'config_version=5\n');
    await server.initialize('regression-test');
    const status = async (): Promise<unknown> =>
      parseTextContent(await server.request('tools/call', { name: 'editor_status', arguments: {} }));

    const other = await game(theirs);
    const aside = await status();
    const listed = asArray(get(aside, 'game', 'runtimes'));
    assert.equal(listed.length, 1, JSON.stringify(aside));
    assert.equal(get(listed[0], 'pid'), other, JSON.stringify(aside));
    assert.equal(
      get(listed[0], 'reachable'),
      true,
      `the other project's game answers: ${JSON.stringify(aside)}`,
    );
    assert.equal(get(listed[0], 'ofThisProject'), false, JSON.stringify(aside));
    assert.equal(
      get(aside, 'game', 'runtimeConnected'),
      false,
      `not this project's: ${JSON.stringify(aside)}`,
    );

    // A probe's editor_status said runtimeConnected true about a game on the release before, which
    // every runtime call refused.
    const stale = await game(mine, '0.0.1');
    const behind = await status();
    const old = asArray(get(behind, 'game', 'runtimes')).find((one) => get(one, 'pid') === stale);
    assert.deepEqual(
      [get(old, 'ofThisProject'), get(old, 'reachable'), get(old, 'addonIsStale')],
      [true, true, true],
      JSON.stringify(behind),
    );
    assert.equal(
      get(behind, 'game', 'runtimeConnected'),
      false,
      `nor a game on another release's addon: ${JSON.stringify(behind)}`,
    );

    const own = await game(mine);
    const beside = await status();
    const ours = asArray(get(beside, 'game', 'runtimes')).find((one) => get(one, 'pid') === own);
    assert.equal(get(ours, 'ofThisProject'), true, JSON.stringify(beside));
    assert.equal(
      get(beside, 'game', 'runtimeConnected'),
      true,
      `this project's game counts: ${JSON.stringify(beside)}`,
    );
  } finally {
    await server.stop();
    for (const answering of listening) {
      answering.close();
    }
    for (const child of children) {
      child.kill();
    }
    sweep(mine);
    sweep(theirs);
    sweep(runtimeDir);
  }
}

/**
 * A runtime call that overlapped another on the same game says so, on both answers.
 *
 * Reported from game-d as physics stalling during runtime_wait: the read before a 120-frame wait,
 * the wait and the read after it went out as one batch of tool calls, so the read after was answered
 * during the wait, and nothing in either answer said they had run together. Two fake games, the
 * wait on one answered after 1.5s: a call to the same game sent during it is listed on both answers,
 * one to the other game during it is not, and one to the same game after it is not.
 */
export async function testACallBesideAnotherOnTheGameSaysSo(): Promise<void> {
  const project = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-alongside-'));
  const runtimeDir = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-alongside-rt-'));
  writeFileSync(join(project, 'project.godot'), 'config_version=5\n');
  const ONE_PIXEL_PNG =
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==';
  const listening: Server[] = [];
  const children: ChildProcess[] = [];
  const game = async (): Promise<number> => {
    const answering = createServer((socket) => {
      socket.setEncoding('utf8');
      socket.write(`${JSON.stringify({ type: 'welcome', protocol: RUNTIME_PROTOCOL })}\n`);
      let buffered = '';
      socket.on('data', (chunk: string) => {
        buffered += chunk;
        for (let at = buffered.indexOf('\n'); at !== -1; at = buffered.indexOf('\n')) {
          const asked: unknown = JSON.parse(buffered.slice(0, at));
          buffered = buffered.slice(at + 1);
          answerAsAGameBesideAnother(socket, asked, ONE_PIXEL_PNG);
        }
      });
      socket.on('error', () => {});
    });
    listening.push(answering);
    await listenOnAReservedPort(answering);
    const holder = spawnHidden(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });
    children.push(holder);
    const pid = holder.pid ?? 0;
    writeFileSync(
      join(runtimeDir, `runtime-${pid}.json`),
      JSON.stringify({
        protocol: RUNTIME_PROTOCOL,
        pid,
        port: portOf(answering),
        address: '127.0.0.1',
        project: { name: basename(project), path: project },
        addon_version: SERVER_VERSION,
        addon_digest: shippedRuntimeDigest(),
      }),
      'utf8',
    );
    return pid;
  };
  const server = new ServerProcess({
    env: { GDHARNESS_PROJECT: project, GDHARNESS_RUNTIME_DIR: runtimeDir },
  });
  try {
    const one = await game();
    const two = await game();
    await server.initialize('regression-test');
    const call = async (name: string, args: Record<string, unknown>): Promise<unknown> =>
      parseTextContent(await server.request('tools/call', { name, arguments: args }));
    const invoke = (pid: number): Promise<unknown> =>
      call('runtime_invoke', { op: 'call', nodePath: '/root/Main', method: 'count', pid });

    const waiting = call('runtime_wait', { op: 'frames', frames: 90, pid: one });
    await delay(400);
    const [during, elsewhere] = await Promise.all([invoke(one), invoke(two)]);
    const waited = await waiting;
    const after = await invoke(one);

    assert.equal(get(waited, 'type'), 'waited', JSON.stringify(waited));
    assert.deepEqual(get(waited, 'ranAlongside'), ['runtime_invoke call'], JSON.stringify(waited));
    assert.equal(get(during, 'result'), 7, JSON.stringify(during));
    assert.deepEqual(get(during, 'ranAlongside'), ['runtime_wait frames'], JSON.stringify(during));
    assert.match(String(get(during, 'alongsideNote')), /answered as each finishes/, JSON.stringify(during));
    assert.equal(get(elsewhere, 'result'), 7, `the other game answered: ${JSON.stringify(elsewhere)}`);
    assert.equal(
      get(elsewhere, 'ranAlongside'),
      undefined,
      `a call to another game is not beside this one: ${JSON.stringify(elsewhere)}`,
    );
    assert.equal(get(after, 'result'), 7, `the call after answered: ${JSON.stringify(after)}`);
    assert.equal(
      get(after, 'ranAlongside'),
      undefined,
      `a call sent after the wait answered ran on its own: ${JSON.stringify(after)}`,
    );

    // A capture answers in prose beside its image, so it says so there.
    const again = call('runtime_wait', { op: 'frames', frames: 90, pid: one });
    await delay(400);
    const captured =
      textOf(
        await server.request('tools/call', {
          name: 'runtime_capture',
          arguments: { op: 'screenshot', pid: one },
        }),
      ) ?? '';
    await again;
    assert.match(captured, /^Screenshot captured: 1x1 png/, captured);
    assert.match(
      captured,
      /Ran alongside runtime_wait frames\. Another call on this game was running/,
      captured,
    );
  } finally {
    await server.stop();
    for (const answering of listening) {
      answering.close();
    }
    for (const child of children) {
      child.kill();
    }
    sweep(project);
    sweep(runtimeDir);
  }
}

/** A fake game's answer to one request: a one-pixel capture, a wait that ends after 1.5s, or a method result of 7. */
function answerAsAGameBesideAnother(socket: Socket, asked: unknown, onePixelPng: string): void {
  const writeTo = get(asked, 'params', 'output_path');
  if (get(asked, 'command') === 'capture_screenshot' && typeof writeTo === 'string') {
    writeFileSync(writeTo, Buffer.from(onePixelPng, 'base64'));
    socket.write(
      `${JSON.stringify({ id: get(asked, 'id'), type: 'screenshot_file', path: writeTo, width: 1, height: 1, format: 'png' })}\n`,
    );
  } else if (get(asked, 'command') === 'wait_frames') {
    setTimeout(() => {
      socket.write(
        `${JSON.stringify({ id: get(asked, 'id'), type: 'waited', frames: 90, elapsed_ms: 1500 })}\n`,
      );
    }, 1500);
  } else {
    socket.write(`${JSON.stringify({ id: get(asked, 'id'), type: 'method_result', result: 7 })}\n`);
  }
}

/**
 * A test server writes its run where no real run is, and is shown to have written one.
 *
 * Without the isolation this asserts, a suite run on a developer's machine ended another project's
 * bench, six times in fifty minutes, by adopting the note it found in the runtime directory every
 * gdharness on a machine shares. Seeing that directory not grow during a suite is the weakest kind
 * of evidence there is: a suite that stopped starting servers leaves it exactly as untouched.
 *
 * So both halves are asserted here, and the positive one first. The server must write a record
 * naming the run it started, which is the instrument reporting that it fired, and that record must
 * be in the directory this server was given rather than the shared one.
 */
export async function testATestServerWritesWhereNoRealRunIs(): Promise<void> {
  const project = mkdtempSync(join(tmpdir(), 'gdharness-isolation-'));
  // Where this project's note would land in the directory every gdharness on the machine shares.
  const shared = runRecordPath(project, runtimeDirectory(withoutRuntimeDir(process.env)));
  // Read rather than removed: something of this machine's may be running, and a fixture that
  // cleared it would be doing the very thing it is here to prove cannot happen.
  const before = existsSync(shared) ? readFileSync(shared, 'utf8') : null;
  const server = new ServerProcess({ env: { GODOT_PATH: standInEngine() } });
  try {
    writeFileSync(
      join(project, 'project.godot'),
      '; Engine configuration file.\nconfig_version=5\n\n[application]\nconfig/name="Alone"\n' +
        'run/main_scene="res://main.tscn"\n',
    );
    writeFileSync(join(project, 'main.tscn'), '[gd_scene format=3]\n\n[node name="Main" type="Node"]\n');

    await server.initialize('regression-test');
    const started = jsonOf(
      textOf(
        await server.request('tools/call', {
          name: 'editor_run',
          arguments: { projectPath: project, op: 'start', headless: true },
        }),
      ) ?? '',
      'editor_run start',
    );
    const pid = asNumber(get(started, 'pid'));
    assert.ok(pid > 0, `the fixture needs a run to have been started: ${JSON.stringify(started)}`);

    assert.ok(server.runtimeDir !== null, 'a server given no runtime directory is given one here');
    const ours = runRecordPath(project, server.runtimeDir);
    assert.ok(existsSync(ours), `the run is recorded in this server's own directory: ${ours}`);
    assert.equal(
      get(JSON.parse(readFileSync(ours, 'utf8')), 'pid'),
      pid,
      'and the record is this run, so the write above is the one being checked',
    );

    const after = existsSync(shared) ? readFileSync(shared, 'utf8') : null;
    assert.equal(after, before, 'while the directory every gdharness shares is left as it was');
  } finally {
    await server.stop();
    sweep(project);
  }
}

/**
 * A start does not sit out its budget on a game that is already over.
 *
 * The wait is for an announcement, and a process that has exited is not going to make one. A boot
 * that dies on a parse error is gone in half a second, and waiting the rest of the budget out
 * delays the very answer that says so. Driven with a fake engine, which exits at once, so what is
 * measured is the waiting rather than anything Godot does.
 *
 * The budget is ten seconds here and the answer has to arrive well inside it, which is also the
 * only assertion that runtimeWaitMs reaches the wait at all: the default is five.
 */
export async function testAStartStopsWaitingForAGameThatIsOver(): Promise<void> {
  const project = mkdtempSync(join(tmpdir(), 'gdharness-over-'));
  const runtimeDir = mkdtempSync(join(tmpdir(), 'gdharness-over-runtime-'));
  try {
    writeFileSync(
      join(project, 'project.godot'),
      '; Engine configuration file.\nconfig_version=5\n\n[application]\nconfig/name="Over"\n' +
        'run/main_scene="res://main.tscn"\n',
    );
    writeFileSync(join(project, 'main.tscn'), '[gd_scene format=3]\n\n[node name="Main" type="Node"]\n');
    // The wait only happens for a project that could announce, which is one with the addon on
    // disk. Its contents do not matter: nothing runs it here.
    mkdirSync(join(project, 'addons', 'gdharness_runtime'), { recursive: true });
    writeFileSync(join(project, 'addons', 'gdharness_runtime', 'runtime_autoload.gd'), 'extends Node\n');

    await withStdioServer(
      async (call) => {
        const started = Date.now();
        const answer: unknown = JSON.parse(
          await call('editor_run', {
            projectPath: project,
            op: 'start',
            headless: true,
            runtimeWaitMs: 10_000,
          }),
        );
        const waited = Date.now() - started;
        const runtime = get(answer, 'runtime');
        assert.equal(get(runtime, 'listening'), false, JSON.stringify(answer));
        assert.equal(
          get(runtime, 'mayYetAnnounce'),
          false,
          `a game that is over is not going to announce: ${JSON.stringify(runtime)}`,
        );
        assert.match(String(get(runtime, 'note')), /no longer running/, JSON.stringify(runtime));
        assert.ok(waited < 8_000, `the answer should not wait out the budget: ${waited}ms`);
      },
      { GODOT_PATH: standInEngine(), GDHARNESS_RUNTIME_DIR: runtimeDir },
    );
  } finally {
    sweep(project);
    sweep(runtimeDir);
  }
}

/**
 * A game whose runtime came up and that quit straight away is told so, not that nothing announced.
 *
 * The runtime announces in its own _ready and takes the announcement away as the game quits, so a
 * scene that quits in its first frame is announced for less time than the start's wait takes
 * between looks. A probe session's start on such a game answered "nothing announced itself", beside
 * output saying the runtime was listening. The control is the same scene with the addon on disk but
 * not registered, which never comes up and is told nothing announced.
 *
 * Whether a start meets the real game listening or gone is a race, and both answers are right, so
 * that start is held only to the one it gave. A Windows runner's first frame outlasted every look,
 * and a game that killed itself instead was still alive to the operating system while Windows ended
 * it, so neither ever reached the note. The note is held with a herald in place of the runtime: an
 * autoload that prints the line the runtime prints once it is listening and quits without
 * announcing, which is the state the note is for every time. The real run checks the line is the
 * one the herald copies.
 */
export async function testARuntimeThatCameAndWentIsSaidToHave(): Promise<void> {
  const godotPath = resolveGodotPath();
  if (!godotPath) {
    if (process.env['GDHARNESS_REQUIRE_GODOT']) {
      throw new Error('GDHARNESS_REQUIRE_GODOT is set and GODOT_PATH names no existing file.');
    }
    console.log('runtime that came and went regression skipped (Godot not found)');
    return;
  }
  const runtimeDir = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-came-and-went-rt-'));
  const LISTENING = '[gdharness] runtime listening on 127.0.0.1:1, announced at nowhere';
  const project = (autoload: 'runtime' | 'herald' | 'none'): string => {
    const dir = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-came-and-went-'));
    const registered = {
      runtime: `\n[autoload]\n\n${RUNTIME_AUTOLOAD.name}="*res://${RUNTIME_SCRIPT}"\n`,
      herald: '\n[autoload]\n\nHerald="*res://herald.gd"\n',
      none: '',
    }[autoload];
    writeFileSync(
      join(dir, 'project.godot'),
      '; Engine configuration file.\nconfig_version=5\n\n[application]\nconfig/name="CameAndWent"\n' +
        'run/main_scene="res://main.tscn"\n' +
        registered,
    );
    writeFileSync(
      join(dir, 'herald.gd'),
      `extends Node\n\n\nfunc _ready() -> void:\n\tprint("${LISTENING}")\n\tget_tree().quit()\n`,
    );
    writeFileSync(join(dir, 'main.gd'), 'extends Node\n\n\nfunc _ready() -> void:\n\tget_tree().quit()\n');
    writeFileSync(
      join(dir, 'main.tscn'),
      '[gd_scene load_steps=2 format=3]\n\n[ext_resource type="Script" path="res://main.gd" id="1"]\n\n' +
        '[node name="Main" type="Node"]\nscript = ExtResource("1")\n',
    );
    cpSync(join('src', 'godot', 'addons', 'gdharness_runtime'), join(dir, 'addons', 'gdharness_runtime'), {
      recursive: true,
    });
    return dir;
  };
  const cameUp = project('runtime');
  const heralded = project('herald');
  const neverUp = project('none');
  try {
    await withStdioServer(
      async (call) => {
        // Each game quits on its own, and its run is waited out before the next project's start,
        // which this server refuses while it holds a run of another project.
        const started = async (dir: string): Promise<unknown> => {
          const answer: unknown = JSON.parse(
            await call(
              'editor_run',
              { projectPath: dir, op: 'start', headless: true, runtimeWaitMs: 20_000 },
              ENGINE_CALL_TIMEOUT_MS,
            ),
          );
          const ended: unknown = JSON.parse(
            await call(
              'editor_run',
              { projectPath: dir, op: 'wait', timeoutMs: 20_000 },
              ENGINE_CALL_TIMEOUT_MS,
            ),
          );
          assert.equal(get(ended, 'running'), false, `the run of ${dir} ended: ${JSON.stringify(ended)}`);
          return answer;
        };
        const cameAndWent = /^the game's runtime came up and the game quit before this start could reach it/;
        const real = await started(cameUp);
        const output = await call('editor_output', { contains: 'runtime listening on' });
        assert.match(
          output,
          /\[gdharness\] runtime listening on [\d.]+:\d+, announced at /,
          `the runtime did come up, and printed the line the herald copies: ${output}`,
        );
        if (get(real, 'runtime', 'listening') !== true) {
          assert.match(text(get(real, 'runtime', 'note')), cameAndWent, JSON.stringify(real));
        }

        const went = await started(heralded);
        const said = JSON.stringify(went);
        assert.deepEqual(
          [get(went, 'runtime', 'listening'), get(went, 'runtime', 'mayYetAnnounce')],
          [false, false],
          said,
        );
        assert.match(text(get(went, 'runtime', 'note')), cameAndWent, `and the start says so: ${said}`);

        const never = await started(neverUp);
        assert.match(
          text(get(never, 'runtime', 'note')),
          /^nothing announced itself within/,
          `a game whose runtime never came up is told nothing announced: ${JSON.stringify(never)}`,
        );
      },
      { GODOT_PATH: godotPath, GDHARNESS_RUNTIME_DIR: runtimeDir },
    );
  } finally {
    sweep(cameUp);
    sweep(heralded);
    sweep(neverUp);
    sweep(runtimeDir);
  }
}

/**
 * A runtime call made while the game this server just started is still coming up waits for it.
 *
 * Issue #609: a stop, a start straight after it, and the next runtime_wait was refused with "A game
 * with the runtime addon announced itself and its process is gone" about the run that had just
 * been stopped, and told the caller to start another. The new game answered a few seconds later.
 * With nothing announced the refusal only looked at games that had gone.
 *
 * A real engine and the real runtime addon, because the state is two runs of it a moment apart:
 * the first announces and is stopped, which leaves the announcement that was named, and the second
 * is started with no wait at all, so the call lands before it has announced. `listening: false` on
 * that start is held as the setup's own assertion, since a start that found the game up would
 * prove nothing about the call after it.
 */
export async function testARuntimeCallWaitsForTheGameThisServerStarted(): Promise<void> {
  const godotPath = resolveGodotPath();
  if (!godotPath) {
    if (process.env['GDHARNESS_REQUIRE_GODOT']) {
      throw new Error('GDHARNESS_REQUIRE_GODOT is set and GODOT_PATH names no existing file.');
    }
    console.log('runtime call during boot regression skipped (Godot not found)');
    return;
  }
  const project = mkdtempSync(join(tmpdir(), 'gdharness-coming-up-'));
  const runtimeDir = mkdtempSync(join(tmpdir(), 'gdharness-coming-up-runtime-'));
  // A project of its own, so a start naming it gets as far as the run this server holds.
  const elsewhere = mkdtempSync(join(tmpdir(), 'gdharness-not-this-project-'));
  writeFileSync(
    join(elsewhere, 'project.godot'),
    '; Engine configuration file.\nconfig_version=5\n\n[application]\nconfig/name="Elsewhere"\n' +
      'run/main_scene="res://main.tscn"\n',
  );
  writeFileSync(join(elsewhere, 'main.tscn'), '[gd_scene format=3]\n\n[node name="Main" type="Node"]\n');
  // The other project's game starts while this one's is up.
  const server = new ServerProcess({
    env: {
      GODOT_PATH: godotPath,
      GDHARNESS_RUNTIME_DIR: runtimeDir,
      [SLOT_COUNT_VARIABLE]: slotCountForEngines(2),
    },
  });
  const call = async (name: string, args: Record<string, unknown>): Promise<string> =>
    textOf(await server.request('tools/call', { name, arguments: args }, ENGINE_CALL_TIMEOUT_MS)) ?? '';
  try {
    writeFileSync(
      join(project, 'project.godot'),
      '; Engine configuration file.\nconfig_version=5\n\n[application]\nconfig/name="ComingUp"\n' +
        'run/main_scene="res://main.tscn"\n\n[autoload]\n\nSlow="*res://slow.gd"\n' +
        `${RUNTIME_AUTOLOAD.name}="*res://${RUNTIME_SCRIPT}"\n`,
    );
    writeFileSync(join(project, 'main.tscn'), '[gd_scene format=3]\n\n[node name="Main" type="Node"]\n');
    // Loaded ahead of the runtime addon, so the game announces seconds after its start answers. An
    // empty game announced before a start with no wait had answered, and the call never landed first.
    writeFileSync(
      join(project, 'slow.gd'),
      'extends Node\n\n\nfunc _init() -> void:\n\tOS.delay_msec(3000)\n',
    );
    cpSync(
      join('src', 'godot', 'addons', 'gdharness_runtime'),
      join(project, 'addons', 'gdharness_runtime'),
      {
        recursive: true,
      },
    );
    await server.initialize('regression-test');

    const first = jsonOf(
      await call('editor_run', { projectPath: project, op: 'start', headless: true, runtimeWaitMs: 60_000 }),
      'first start',
    );
    assert.equal(
      get(first, 'runtime', 'listening'),
      true,
      `the first game announces: ${JSON.stringify(first)}`,
    );
    const firstPid = asNumber(get(first, 'runtime', 'pid'), 'the first game announced');
    // The explicit stop is the report's first step, and it is checked because a stop that was
    // refused leaves the second start to end the first run instead, which is a different path.
    // A stop or a wait carrying projectPath, as one copied from the start does: another project's
    // is refused and the run goes on, and this project's is taken.
    for (const op of ['stop', 'wait', 'profile']) {
      assert.match(
        await call('editor_run', { op, projectPath: elsewhere }),
        /The run this server holds is of .*, not .*gdharness-not-this-project-\w+, so nothing was/,
        `${op} naming another project is refused`,
      );
    }
    // A start for another project goes beside this run and ends nothing.
    const other = jsonOf(
      await call('editor_run', {
        projectPath: elsewhere,
        op: 'start',
        headless: true,
        runtimeWaitMs: 0,
      }),
      'start naming another project',
    );
    assert.equal(get(other, 'started'), true, JSON.stringify(other));
    assert.equal(get(other, 'endedPreviousRun'), undefined, `nothing was ended: ${JSON.stringify(other)}`);
    // This run was started without the profiler, so a profile naming its own project reaches it
    // and is told that, rather than being refused for the argument.
    assert.match(
      await call('editor_run', { op: 'profile', projectPath: project }),
      /^This run was started without profile: true/,
      'profile naming this project reaches the run',
    );
    const besideStop = jsonOf(
      await call('editor_run', { op: 'stop', projectPath: elsewhere }),
      'stop of the run beside',
    );
    assert.equal(get(besideStop, 'endedPid'), get(other, 'pid'), JSON.stringify(besideStop));
    const still = jsonOf(await call('editor_status', {}), 'status after the refused stop');
    assert.ok(
      asArray(get(still, 'game', 'runtimes')).some((one) => get(one, 'pid') === firstPid),
      `and the run it refused to stop is still going: ${JSON.stringify(still)}`,
    );
    const firstStop = jsonOf(await call('editor_run', { op: 'stop', projectPath: project }), 'first stop');
    assert.equal(get(firstStop, 'stopped'), true, JSON.stringify(firstStop));

    const second = jsonOf(
      await call('editor_run', { projectPath: project, op: 'start', headless: true, runtimeWaitMs: 0 }),
      'second start',
    );
    assert.equal(
      get(second, 'runtime', 'listening'),
      false,
      `the call has to land before it announces: ${JSON.stringify(second)}`,
    );
    assert.equal(get(second, 'runtime', 'mayYetAnnounce'), true, JSON.stringify(second));

    const waited = await call('runtime_wait', { op: 'frames', frames: 1 });
    assert.ok(
      waited.trimStart().startsWith('{'),
      `the wait reaches the new game rather than the stopped one (pid ${firstPid}): ${waited}`,
    );
    // The stopped game can still be listed while its process is being reaped, so what is held is
    // that the new one is there, not that the old one has gone.
    const status = jsonOf(await call('editor_status', {}), 'editor_status');
    const reachable = asArray(get(status, 'game', 'runtimes')).map((one) => get(one, 'pid'));
    assert.ok(
      reachable.some((one) => one !== firstPid),
      `the new game is up beside stopped pid ${firstPid}: ${JSON.stringify(reachable)}`,
    );
    const secondStop = jsonOf(await call('editor_run', { op: 'stop' }), 'second stop');
    assert.equal(get(secondStop, 'stopped'), true, JSON.stringify(secondStop));
  } finally {
    try {
      await call('editor_run', { op: 'stop' });
    } catch {
      // Stopped already, or the server is gone. The sweep below is what must happen.
    }
    await server.stop();
    sweep(project);
    sweep(runtimeDir);
    sweep(elsewhere);
  }
}

/**
 * A game announcing its project by the real path is found by a caller naming it through a link.
 *
 * The engine announces the path it resolved, and a caller names the one they typed. On macOS the
 * temporary directory is a link into /private, and a headless start there waited its whole minute
 * and answered `listening: false` about a game that had announced: the paths were compared as
 * strings. Any project reached through a link is the same case. A junction on Windows, which needs
 * no privileges, stands in for the link.
 */
export function testAGameIsFoundThroughALinkToItsProject(): Promise<void> {
  const root = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-linked-'));
  const real = join(root, 'real');
  const linked = join(root, 'linked');
  const directory = join(root, 'announced');
  mkdirSync(real);
  mkdirSync(directory);
  symlinkSync(real, linked, 'junction');
  writeFileSync(
    join(directory, `runtime-${process.pid}.json`),
    JSON.stringify({
      protocol: RUNTIME_PROTOCOL,
      pid: process.pid,
      port: 51_250,
      address: '127.0.0.1',
      project: { name: 'Linked', path: real },
      addon_version: SERVER_VERSION,
      addon_digest: shippedRuntimeDigest(),
    }),
    'utf8',
  );
  return announcedSince(linked, new Set(), { budgetMs: 2_000, directories: [directory] })
    .then((found) => {
      assert.equal(found[0]?.port, 51_250, 'the game is found by the path the caller named');
      const chosen = chooseRuntime(found, linked);
      assert.ok('endpoint' in chosen, `and chosen for that path: ${JSON.stringify(chosen)}`);
    })
    .finally(() => {
      sweep(root);
    });
}

/**
 * Starting a game and being able to talk to it are two moments, and a start waits for both.
 *
 * The editor answers `play_scene` as soon as it has asked the engine to play, so the call right
 * after a start was answered "No game with the runtime addon is running" about a game that was
 * starting, and the way through was to make the same call again. Twice in one session.
 */
export async function testAStartWaitsForTheGameToAnnounceItself(): Promise<void> {
  const root = mkdtempSync(join(tmpdir(), 'gdharness-waiting-'));
  try {
    const directory = join(root, 'gdharness');
    mkdirSync(directory, { recursive: true });
    const announce = (pid: number, port: number): void => {
      writeFileSync(
        join(directory, `runtime-${pid}.json`),
        JSON.stringify({
          protocol: RUNTIME_PROTOCOL,
          pid,
          port,
          address: '127.0.0.1',
          project: { name: 'Fixture', path: root },
          addon_version: SERVER_VERSION,
          addon_digest: shippedRuntimeDigest(),
        }),
        'utf8',
      );
    };

    // The game already playing when the start was asked for, which is what a game that has just
    // been stopped looks like while it is still dying.
    announce(process.pid, 51_240);
    const before = new Set([process.pid]);

    const late = setTimeout(() => {
      announce(process.ppid, 51_241);
    }, 120);
    try {
      const found = await announcedSince(root, before, { budgetMs: 4_000, directories: [directory] });
      assert.deepEqual(
        found.map((one) => one.port),
        [51_241],
        'the wait ends on the game that was not there before',
      );
    } finally {
      clearTimeout(late);
    }

    // Two in one look, as a game and a worker it started can be: both are handed back, since which
    // is the game is for the caller to tell, and the directory's order says nothing about it.
    const pair = [0, 1].map(() =>
      spawnHidden(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' }),
    );
    try {
      const pids = pair.map((one) => one.pid ?? 0);
      for (const [index, pid] of pids.entries()) {
        announce(pid, 51_242 + index);
      }
      const both = await announcedSince(root, new Set([process.pid, process.ppid]), {
        budgetMs: 4_000,
        directories: [directory],
      });
      assert.deepEqual(
        both.map((one) => one.pid).toSorted((one, other) => one - other),
        [...pids].toSorted((one, other) => one - other),
        'two games announced in one look are both handed back',
      );
    } finally {
      for (const one of pair) {
        one.kill();
      }
    }

    const elsewhere = await announcedSince(join(root, 'elsewhere'), new Set(), {
      budgetMs: 60,
      directories: [directory],
    });
    assert.deepEqual(elsewhere, [], 'a game from another project is not the one being waited for');

    const started = Date.now();
    const seen = new Set([process.pid, process.ppid]);
    const nothing = await announcedSince(root, seen, { budgetMs: 120, directories: [directory] });
    assert.deepEqual(nothing, [], 'and a game that never announces is given up on');
    assert.ok(Date.now() - started >= 100, 'after the budget rather than at once');

    // A game held at a breakpoint cannot announce until it is let go, so the wait ends rather
    // than sitting out the budget on a game that has stopped booting.
    const gaveUp = Date.now();
    const held = await announcedSince(root, seen, {
      budgetMs: 4_000,
      directories: [directory],
      giveUp: () => true,
    });
    assert.deepEqual(held, [], 'a game that has stopped is not waited for');
    assert.ok(Date.now() - gaveUp < 1_000, 'and the wait ends at once rather than at the budget');
  } finally {
    sweep(root);
  }
}

/**
 * An RID a call answers with is an argument the next call takes, and a whole number past 2^53 goes
 * both ways exactly.
 *
 * Issue #1140: runtime_invoke answered get_viewport_rid as {"_type": "RID", "id": ...} and refused
 * that same form as an argument, so RenderingServer's render timing, which takes a viewport's RID,
 * could not be called at all. JSON numbers are doubles on both sides, so a RefCounted's instance id,
 * which has its top bit set, came back as a neighbouring id, and a 64-bit seed sent as a number
 * would be stored as a neighbour of the one sent.
 *
 * Issue #1609: a parameter that declares no type took a bare 125 as 125.0, so a setter comparing it
 * with the int it held refused it. It takes the int GDScript reads the literal as.
 */
export async function testAnRidAndAWholeNumberPast2To53GoBothWays(): Promise<void> {
  const engine = resolveGodotPath();
  if (!engine) {
    if (process.env['GDHARNESS_REQUIRE_GODOT']) {
      throw new Error('GDHARNESS_REQUIRE_GODOT is set and GODOT_PATH names no existing file.');
    }
    console.log('RID argument regression skipped (Godot not found)');
    return;
  }
  await withAPlayingEditor(
    ({ adapter }) =>
      (tool) =>
        tool === 'playing_status'
          ? { ok: true, playing: false, scenePath: '', debugPort: adapter }
          : { ok: true },
    async ({ server, project }) => {
      writeFileSync(
        join(project, 'main.gd'),
        'extends Node\n\nvar seed_kept: int = 0\nvar kept: RefCounted = RefCounted.new()\n\n\n' +
          'func echo(number: int) -> int:\n\treturn number\n\n\n' +
          'func digits(number: int) -> String:\n\treturn str(number)\n\n\n' +
          'func counted() -> RefCounted:\n\treturn kept\n\n\n' +
          'func counted_id() -> String:\n\treturn str(kept.get_instance_id())\n\n\n' +
          'func kind_of(value) -> String:\n\treturn type_string(typeof(value))\n\n\n' +
          'func kind_of_variant(value: Variant) -> String:\n\treturn type_string(typeof(value))\n',
      );
      writeFileSync(
        join(project, 'main.tscn'),
        '[gd_scene load_steps=2 format=3]\n\n[ext_resource type="Script" path="res://main.gd" id="1"]\n\n' +
          '[node name="Main" type="Node"]\nscript = ExtResource("1")\n',
      );
      // A refusal is prose, so it is answered as its text.
      const call = async (name: string, args: Record<string, unknown>): Promise<unknown> => {
        const response = await server.request(
          'tools/call',
          { name, arguments: args },
          ENGINE_CALL_TIMEOUT_MS,
        );
        return parseTextContent(response) ?? { message: textOf(response) };
      };
      const started = await call('editor_run', {
        projectPath: project,
        op: 'start',
        headless: true,
        args: ['--stay'],
        runtimeWaitMs: 30_000,
      });
      if (get(started, 'runtime', 'listening') !== true) {
        const printed = await call('editor_output', { projectPath: project });
        assert.fail(`the game listens: ${JSON.stringify(started)} printed ${JSON.stringify(printed)}`);
      }
      const invoke = (nodePath: string, method: string, args: unknown[] = []): Promise<unknown> =>
        call('runtime_invoke', { op: 'call', nodePath, method, args });

      const viewport = await invoke('/root', 'get_viewport_rid');
      const rid = get(viewport, 'result');
      assert.equal(get(rid, '_type'), 'RID', JSON.stringify(viewport));
      const measured = await invoke('RenderingServer', 'viewport_set_measure_render_time', [rid, true]);
      assert.equal(
        get(measured, 'type'),
        'method_result',
        `the RID read off one call is taken by the next: ${JSON.stringify(measured)}`,
      );
      const timed = await invoke('RenderingServer', 'viewport_get_measured_render_time_cpu', [rid]);
      assert.equal(typeof get(timed, 'result'), 'number', `and read back with it: ${JSON.stringify(timed)}`);

      // The digits of a number past 2^53, sent tagged, arrive as that number and come back so.
      const large = '9007199254740993';
      const echoed = await invoke('/root/Main', 'echo', [{ _type: 'int', value: large }]);
      assert.deepEqual(get(echoed, 'result'), { _type: 'int', value: large }, JSON.stringify(echoed));
      const read = await invoke('/root/Main', 'digits', [{ _type: 'int', value: large }]);
      assert.equal(get(read, 'result'), large, `the game holds the number sent: ${JSON.stringify(read)}`);
      // A number below the bound is still a number.
      const small = await invoke('/root/Main', 'echo', [42]);
      assert.equal(get(small, 'result'), 42, JSON.stringify(small));
      // A parameter that declares no type, with or without the word Variant, takes a bare whole
      // number as an int, a fraction as a float and a tagged whole float as the float it names.
      const kinds: unknown[] = [];
      for (const method of ['kind_of', 'kind_of_variant']) {
        for (const sent of [125, 7.5, { _type: 'float', value: 2 }, -3]) {
          kinds.push(get(await invoke('/root/Main', method, [sent]), 'result'));
        }
      }
      assert.deepEqual(
        kinds,
        ['int', 'float', 'float', 'int', 'int', 'float', 'float', 'int'],
        'an untyped parameter reads a bare whole number as GDScript reads the literal',
      );
      // Sent as a number it may already be a neighbour, so it is refused and the tag named.
      const bare = await invoke('/root/Main', 'echo', [9007199254740994]);
      assert.match(
        String(get(bare, 'message')),
        /Main\.echo takes int as argument 1: 9007199254740994 is 2\^53 or more, .*\{"_type": "int", "value": "\.\.\."\}/,
        JSON.stringify(bare),
      );
      const set = await call('runtime_invoke', {
        op: 'set',
        nodePath: '/root/Main',
        property: 'seed_kept',
        value: 9007199254740994,
      });
      assert.match(
        text(get(set, 'message')),
        /Main\.seed_kept holds int: 9007199254740994 is 2\^53/,
        JSON.stringify(set),
      );
      const waited = await call('runtime_wait', {
        op: 'until',
        nodePath: '/root/Main',
        property: 'seed_kept',
        value: 9007199254740994,
        timeoutMs: 100,
      });
      assert.match(
        String(get(waited, 'message')),
        /\/root\/Main\.seed_kept holds int: 9007199254740994 is 2\^53/,
        `a wait is refused the same way: ${JSON.stringify(waited)}`,
      );

      // A RefCounted's id, which a number cannot hold, is answered as the game has it.
      const id = await invoke('/root/Main', 'counted_id');
      const counted = await invoke('/root/Main', 'counted');
      assert.deepEqual(
        get(counted, 'result', 'id'),
        { _type: 'int', value: get(id, 'result') },
        `the id is the game's own: ${JSON.stringify([id, counted])}`,
      );
      await call('editor_run', { op: 'stop' });
    },
    { realAddon: true, engine },
  );
}

/**
 * A wait for words leaves the game it watches its speed.
 *
 * It looked through every node on the screen every frame, and asked each for its property list to
 * learn whether it had text. On a screen of 3,500 nodes the game fell from 60 frames a second to 11.
 * Its own clock slowed with it, and a wait for a date timed out. Measured here as the frame rate
 * during a words wait against the rate during a property wait over the same time, in one game.
 *
 * Twenty thousand nodes rather than the reported 3,500, because two things keep the rate and each
 * needs a scene that shows it. Reading text cheaply makes a look on 3,500 nodes cost well under a
 * frame, so looking every frame kept the rate and pacing went untested. At this size a cheap look
 * still costs a real share of a frame, and only pacing keeps the rate. Pacing alone would keep the
 * rate over the expensive reading too, by looking once in the whole wait, which the count of looks
 * shows.
 */
export async function testAWordsWaitLeavesTheGameItsSpeed(): Promise<void> {
  const engine = resolveGodotPath();
  if (!engine) {
    if (process.env['GDHARNESS_REQUIRE_GODOT']) {
      throw new Error('GDHARNESS_REQUIRE_GODOT is set and GODOT_PATH names no existing file.');
    }
    console.log('words wait speed regression skipped (Godot not found)');
    return;
  }
  await withAPlayingEditor(
    ({ adapter }) =>
      (tool) =>
        tool === 'playing_status'
          ? { ok: true, playing: false, scenePath: '', debugPort: adapter }
          : { ok: true },
    async ({ server, project }) => {
      writeFileSync(
        join(project, 'main.gd'),
        'extends Control\n\nvar never: int = 0\nvar date: Label = Label.new()\n\n\n' +
          'func _ready() -> void:\n' +
          '\tvar small: Control = Control.new()\n\tsmall.name = "Small"\n\tadd_child(small)\n' +
          '\tvar large: Control = Control.new()\n\tlarge.name = "Large"\n\tadd_child(large)\n' +
          '\tfor row: int in 4000:\n' +
          '\t\tvar line: HBoxContainer = HBoxContainer.new()\n' +
          '\t\tvar into: Control = small if row < 700 else large\n\t\tinto.add_child(line)\n' +
          '\t\tfor cell: int in 2:\n\t\t\tvar label: Label = Label.new()\n' +
          '\t\t\tlabel.text = "row %d cell %d" % [row, cell]\n\t\t\tline.add_child(label)\n' +
          '\t\tvar go: Button = Button.new()\n\t\tgo.text = "Go %d" % row\n\t\tline.add_child(go)\n' +
          '\t\tline.add_child(ColorRect.new())\n' +
          '\tdate.text = "Day 16"\n\tsmall.add_child(date)\n\n\n' +
          'func turn_the_day() -> void:\n\tdate.text = "Day 17"\n\n\n' +
          'func turn_the_week() -> void:\n\tdate.text = "Week 3"\n',
      );
      writeFileSync(
        join(project, 'main.tscn'),
        '[gd_scene load_steps=2 format=3]\n\n[ext_resource type="Script" path="res://main.gd" id="1"]\n\n' +
          '[node name="Main" type="Control"]\nscript = ExtResource("1")\n',
      );
      const call = async (name: string, args: Record<string, unknown>): Promise<unknown> =>
        parseTextContent(
          await server.request('tools/call', { name, arguments: args }, ENGINE_CALL_TIMEOUT_MS),
        );
      const started = await call('editor_run', {
        projectPath: project,
        op: 'start',
        headless: true,
        args: ['--stay'],
        runtimeWaitMs: 30_000,
      });
      assert.equal(get(started, 'runtime', 'listening'), true, JSON.stringify(started));
      // Rates are taken from the frames and time each wait counted. The game's own frame counter
      // read either side of the call also counts the frames of the calls reading it, which hid a
      // wait running at a third of the rate behind a figure near the unwatched one.
      const waitOn = (nodePath: string, args: Record<string, unknown>): Promise<unknown> =>
        call('runtime_wait', { op: 'until', nodePath, timeoutMs: 2_000, ...args });

      // What a look costs, over part of the scene the size of the report's. A look that asks
      // every node for its property list costs over a second here, and pacing then leaves one look
      // in the wait besides the last. Read cheaply, a look costs milliseconds, or 46 to 61 on the
      // macOS runner. There a wait of two seconds fitted four looks, so the count says how fast the
      // runner is as much as how the look reads.
      const small = await waitOn('/root/Main/Small', { says: 'words nobody says' });
      assert.ok(
        asNumber(get(small, 'looking_ms')) / asNumber(get(small, 'looks')) < 200,
        `a look at 3,500 nodes for words costs a fraction of a second: ${JSON.stringify(small)}`,
      );

      // Three waits of each kind taken in turn and added up. On the macOS runner the game's rate
      // drifts by up to a third between two windows with nothing changed: a scene nobody watched ran
      // at 64, 59, 65 and 43 frames a second in four windows in a row. One wait of each compared
      // that drift as often as the watching, and fell below half twice (41.9 against 84, 36.5
      // against 73.5) while timing every frame showed the frames between looks keeping the pace of
      // the waits beside them.
      const unwatched: unknown[] = [];
      const watched: unknown[] = [];
      for (let round = 0; round < 3; round += 1) {
        const property = await waitOn('/root/Main', { property: 'never', value: 1 });
        assert.equal(get(property, 'met'), false, JSON.stringify(property));
        assert.equal(get(property, 'waited_for'), 1, JSON.stringify(property));
        unwatched.push(property);
        const words = await waitOn('/root/Main', { says: 'words nobody says' });
        assert.equal(get(words, 'met'), false, JSON.stringify(words));
        watched.push(words);
      }
      const total = (answers: unknown[], field: string): number =>
        answers.reduce<number>(
          (sum, answer) => sum + asNumber(get(answer, field), JSON.stringify(answer)),
          0,
        );
      // How long the looks took, so a game that lost its speed says whether the looks took it or the
      // frames between them ran slow.
      for (const answer of watched) {
        const took = asNumber(get(answer, 'looking_ms'), JSON.stringify(answer));
        assert.ok(
          took > 0 && took <= asNumber(get(answer, 'elapsed_ms')),
          `the looks took part of the wait: ${JSON.stringify(answer)}`,
        );
      }
      const looking = total(watched, 'looking_ms');
      const elapsed = total(watched, 'elapsed_ms');
      const watchedRate = (total(watched, 'frames') / elapsed) * 1000;
      const unwatchedRate = (total(unwatched, 'frames') / total(unwatched, 'elapsed_ms')) * 1000;
      const between = (total(watched, 'frames') / (elapsed - looking)) * 1000;
      assert.ok(
        watchedRate >= unwatchedRate / 2,
        `the game runs at ${watchedRate} frames a second while words are waited for, against ${unwatchedRate} while a property is; the looks took ${looking}ms of the ${elapsed}, and the frames between them ran at ${between} a second: ${JSON.stringify({ watched, unwatched })}`,
      );

      // Words that arrive after the last paced look and before the time runs out are still found:
      // on the whole scene the looks are about half a second apart, so a wait of 300ms with the day
      // turned 100ms into it meets only through the look taken as the time runs out.
      const [late] = await Promise.all([
        call('runtime_wait', { op: 'until', nodePath: '/root/Main', says: 'Day 17', timeoutMs: 300 }),
        delay(100).then(() =>
          call('runtime_invoke', { op: 'call', nodePath: '/root/Main', method: 'turn_the_day' }),
        ),
      ]);
      assert.equal(
        get(late, 'met'),
        true,
        `words that came between looks are found: ${JSON.stringify(late)}`,
      );
      // A wait whose first look outlasts its time still lets the game run a whole frame before the
      // last look. On a loaded runner a look over the whole scene outlasted the 300ms above, the last
      // look followed in the same frame, and the day turned during the first one went unread.
      const outlasted = await call('runtime_wait', {
        op: 'until',
        nodePath: '/root/Main',
        says: 'words nobody says',
        timeoutMs: 1,
      });
      assert.ok(
        get(outlasted, 'met') === false && asNumber(get(outlasted, 'frames')) >= 2,
        `a whole frame passes before the last look: ${JSON.stringify(outlasted)}`,
      );

      // And words that are there are found.
      const turned = await call('runtime_wait', {
        op: 'until',
        nodePath: '/root/Main',
        says: 'Day 17',
        timeoutMs: 5_000,
      });
      assert.equal(get(turned, 'met'), true, JSON.stringify(turned));

      // A look over the whole scene costs tens of milliseconds, and the paced looks read it a slice
      // to a frame, so none of them holds a frame the way the last look of the wait above did, which
      // is read whole. Read whole, every paced look held a frame that long, and a game logging its
      // own frame times saw a long frame every few dozen that came and went with the wait.
      const [season] = await Promise.all([
        call('runtime_wait', { op: 'until', nodePath: '/root/Main', says: 'Week 3', timeoutMs: 10_000 }),
        delay(500).then(() =>
          call('runtime_invoke', { op: 'call', nodePath: '/root/Main', method: 'turn_the_week' }),
        ),
      ]);
      const whole = asNumber(get(outlasted, 'longest_hold_ms'), JSON.stringify(outlasted));
      const sliced = asNumber(get(season, 'longest_hold_ms'), JSON.stringify(season));
      assert.ok(
        get(season, 'met') === true && sliced > 0 && sliced < whole / 3,
        `the paced looks held a frame for at most ${sliced}ms, against ${whole}ms for a look read whole: ${JSON.stringify({ season, outlasted })}`,
      );
      await call('editor_run', { op: 'stop' });
    },
    { realAddon: true, engine },
  );
}

/**
 * frame_time is the frame as it passed, not the engine's once-a-second worst process step.
 *
 * It was Performance.TIME_PROCESS, which the engine sets once a second to the slowest process step of
 * that second: downstream a game whose frames took 16.8ms read 0.0478, and one taking 46ms read
 * 0.0546. Here one frame in twenty is held 30ms, so the slowest step is near 30ms while the mean frame
 * is a small part of it, and the mean is checked against the rate a frames wait measured over the same
 * stretch of the game.
 */
export async function testTheFrameTimeIsTheFrame(): Promise<void> {
  const engine = resolveGodotPath();
  if (!engine) {
    if (process.env['GDHARNESS_REQUIRE_GODOT']) {
      throw new Error('GDHARNESS_REQUIRE_GODOT is set and GODOT_PATH names no existing file.');
    }
    console.log('frame time regression skipped (Godot not found)');
    return;
  }
  await withAPlayingEditor(
    ({ adapter }) =>
      (tool) =>
        tool === 'playing_status'
          ? { ok: true, playing: false, scenePath: '', debugPort: adapter }
          : { ok: true },
    async ({ server, project }) => {
      // The held step has to stand clear of an ordinary frame, which is about 7 ms headless but took
      // 24 ms on a loaded macOS runner, where a 30 ms hold left the mean within half of the slowest
      // step. Held 120 ms, the slowest step is twice the mean while ordinary frames stay under 50 ms.
      writeFileSync(
        join(project, 'main.gd'),
        'extends Node\n\nvar frames: int = 0\n\n\nfunc _process(_delta: float) -> void:\n' +
          '\tframes += 1\n\tif frames % 20 == 0:\n\t\tOS.delay_msec(120)\n',
      );
      writeFileSync(
        join(project, 'main.tscn'),
        '[gd_scene load_steps=2 format=3]\n\n[ext_resource type="Script" path="res://main.gd" id="1"]\n\n' +
          '[node name="Main" type="Node"]\nscript = ExtResource("1")\n',
      );
      const call = async (name: string, args: Record<string, unknown>): Promise<unknown> =>
        parseTextContent(
          await server.request('tools/call', { name, arguments: args }, ENGINE_CALL_TIMEOUT_MS),
        );
      const started = await call('editor_run', {
        projectPath: project,
        op: 'start',
        headless: true,
        args: ['--stay'],
        runtimeWaitMs: 30_000,
      });
      assert.equal(get(started, 'runtime', 'listening'), true, JSON.stringify(started));
      // Long enough for the window to fill and for the engine's monitor to have been set once.
      const waited = await call('runtime_wait', { op: 'frames', frames: 160 });
      const measured =
        asNumber(get(waited, 'elapsed_ms'), JSON.stringify(waited)) /
        asNumber(get(waited, 'frames'), JSON.stringify(waited)) /
        1000;
      const counted = asNumber(
        get(
          await call('runtime_inspect', { op: 'property', nodePath: '/root/Main', property: 'frames' }),
          'value',
        ),
        'Main.frames',
      );
      const metrics = await call('runtime_inspect', { op: 'metrics' });
      const read = (name: string): number => asNumber(get(metrics, 'data', name), JSON.stringify(metrics));
      const shown = `${JSON.stringify(metrics)}, a frames wait measured ${measured}s a frame, Main counted ${counted}`;
      assert.equal(read('frames_timed'), 120, `the window is full: ${shown}`);
      // Headless, nothing is drawn, so the frames the game ran are counted by process_frames, which
      // has to cover every frame Main's _process saw and not run far ahead of it.
      assert.ok(
        read('process_frames') >= counted && read('process_frames') < counted + 60,
        `process_frames counts the frames the game ran: ${shown}`,
      );
      assert.ok(read('physics_frames') > 0, `physics_frames counts the physics steps: ${shown}`);
      assert.ok(
        read('frame_time') > measured / 2 && read('frame_time') < measured * 2,
        `frame_time is the frame the wait measured: ${shown}`,
      );
      assert.ok(read('frame_time_max') >= 0.115, `frame_time_max is the held frame: ${shown}`);
      assert.ok(
        read('process_time_max') >= 0.115 && read('frame_time') < read('process_time_max') / 2,
        `process_time_max is the engine's slowest step, which the mean frame is well under: ${shown}`,
      );
      assert.equal(get(metrics, 'data', 'vsync'), 'none, headless', shown);
      await call('editor_run', { op: 'stop' });
    },
    { realAddon: true, engine },
  );
}

/**
 * A property path steps into a vector's components, and the other values read by theirs, to read,
 * to wait on and to write one axis.
 *
 * Reported downstream: game-d pushed a stick until the pad pointer had travelled far enough,
 * and a wait on `at:x >= 880` was refused, "holds no object to read x off", so the pointer ran past
 * its mark while the next call was on its way; `size:x` on a Control was refused the same way. A
 * component of a value is a copy, so a write into one is put back where it was read from: a
 * setter counts that it ran, a transform's origin is a copy inside a copy, and what a call
 * returned is kept nowhere and is refused.
 */
export async function testAPathStepsIntoAVectorsComponents(): Promise<void> {
  const engine = resolveGodotPath();
  if (!engine) {
    if (process.env['GDHARNESS_REQUIRE_GODOT']) {
      throw new Error('GDHARNESS_REQUIRE_GODOT is set and GODOT_PATH names no existing file.');
    }
    console.log('vector component path regression skipped (Godot not found)');
    return;
  }
  await withAPlayingEditor(
    ({ adapter }) =>
      (tool) =>
        tool === 'playing_status'
          ? { ok: true, playing: false, scenePath: '', debugPort: adapter }
          : { ok: true },
    async ({ server, project }) => {
      writeFileSync(
        join(project, 'main.gd'),
        [
          'extends Node',
          '',
          'var pointer: Vector2 = Vector2(0, 40)',
          'var cell: Vector2i = Vector2i(3, 4)',
          'var spot: Rect2 = Rect2(1, 2, 30, 40)',
          'var placed: Transform2D = Transform2D(0.0, Vector2(5, 6))',
          'var tint: Color = Color(0.25, 0.5, 0.75, 1.0)',
          'var count: int = 3',
          'var flag: bool = false',
          'var loose = 4',
          'var guarded_writes: int = 0',
          'var guarded: Vector2 = Vector2(1, 2):',
          '\tset(value):',
          '\t\tguarded = value',
          '\t\tguarded_writes += 1',
          '',
          '',
          'func area() -> Rect2:',
          '\treturn Rect2(7, 8, 9, 10)',
          '',
          '',
          'func step(by: int) -> int:',
          '\treturn count + by',
          '',
          '',
          'func _process(_delta: float) -> void:',
          '\tpointer.x += 10.0',
          '',
        ].join('\n'),
      );
      writeFileSync(
        join(project, 'main.tscn'),
        '[gd_scene load_steps=2 format=3]\n\n[ext_resource type="Script" path="res://main.gd" id="1"]\n\n' +
          '[node name="Main" type="Node"]\nscript = ExtResource("1")\n\n' +
          '[node name="Room" type="Control" parent="."]\noffset_left = 10.0\noffset_top = 20.0\n' +
          'offset_right = 310.0\noffset_bottom = 220.0\n',
      );
      const call = async (name: string, args: Record<string, unknown>): Promise<string> =>
        textOf(await server.request('tools/call', { name, arguments: args }, ENGINE_CALL_TIMEOUT_MS)) ?? '';
      const read = async (nodePath: string, property: string): Promise<string> =>
        await call('runtime_inspect', { op: 'property', nodePath, property });
      const value = async (nodePath: string, property: string): Promise<unknown> => {
        const said = await read(nodePath, property);
        assert.ok(said.startsWith('{'), `${nodePath} ${property} reads as a value: ${said}`);
        return get(JSON.parse(said), 'value');
      };
      const started = await call('editor_run', {
        projectPath: project,
        op: 'start',
        headless: true,
        args: ['--stay'],
        engineArgs: ['--max-fps', '60'],
        runtimeWaitMs: 30_000,
      });
      assert.match(started, /"listening": true/, started);

      // Read: an axis of a vector, an axis of a vector inside a rectangle, a colour's channel and an
      // integer vector's axis, each as the number it is.
      assert.equal(await value('/root/Main/Room', 'size:x'), 300, 'a Control is as wide as its size says');
      assert.equal(
        await value('/root/Main', 'spot:size:y'),
        40,
        'a step into a rectangle and on into its size',
      );
      assert.equal(await value('/root/Main', 'tint:b'), 0.75, "a colour's channel");
      assert.equal(await value('/root/Main', 'cell:y'), 4, "an integer vector's axis");
      assert.equal(await value('/root/Main', 'placed:origin:x'), 5, "a transform's origin");
      const noSuch = await read('/root/Main/Room', 'size:z');
      assert.match(noSuch, /size is a Vector2, so it has no z\. It has x, y/, noSuch);
      // A property the node lacks is offered the ones it has nearest it, as a misspelt one usually
      // is among them.
      const misspelt = await read('/root/Main/Room', 'sizee:x');
      assert.equal(misspelt, '/root/Main/Room has no property sizee. The nearest it has is size');
      // A vector answers the calls that read it, by its own type: an integer vector has no normalized().
      assert.equal(await value('/root/Main', 'cell:length()'), 5, "an integer vector's length");
      assert.equal(await value('/root/Main', 'cell:length_squared()'), 25, 'answered in its own type');
      assert.equal(await value('/root/Main', 'placed:get_origin():y'), 6, 'and walked on into what it gave');
      const unlisted = await read('/root/Main', 'cell:normalized()');
      assert.match(
        unlisted,
        /cell is a Vector2i, and normalized\(\) is not one of the calls a path makes on one, which read it and take no arguments: length\(\), length_squared\(\), abs\(\), sign\(\), aspect\(\), max_axis_index\(\), min_axis_index\(\)\. Its components are x, y/,
        unlisted,
      );
      const argued = await read('/root/Main', 'cell:length(2)');
      assert.match(
        argued,
        /cell is a Vector2i, and a path calls length\(\) on one with no arguments/,
        argued,
      );

      // Waited on, one axis, read every frame: the pointer travels ten a frame.
      const waited = await call('runtime_wait', {
        op: 'until',
        nodePath: '/root/Main',
        property: 'pointer:x',
        compare: '>=',
        value: 300,
        timeoutMs: 20_000,
      });
      assert.equal(get(JSON.parse(waited), 'met'), true, `a wait on one axis is met: ${waited}`);
      assert.equal(
        get(JSON.parse(waited), 'waited_for'),
        undefined,
        `a met wait answers its reading: ${waited}`,
      );
      assert.ok(asNumber(await value('/root/Main', 'pointer:x')) >= 300, waited);
      const behind = await call('runtime_wait', {
        op: 'until',
        nodePath: '/root/Main',
        property: 'pointer:x',
        compare: '<=',
        value: -1,
        timeoutMs: 200,
      });
      assert.equal(get(JSON.parse(behind), 'met'), false, behind);
      assert.equal(
        get(JSON.parse(behind), 'waited_for'),
        -1,
        `a wait that ran out names its value: ${behind}`,
      );
      // And on its length, which is how a wait sees a thing come to rest or get far enough.
      const far = await call('runtime_wait', {
        op: 'until',
        nodePath: '/root/Main',
        property: 'pointer:length()',
        compare: '>=',
        value: 500,
        timeoutMs: 20_000,
      });
      assert.equal(get(JSON.parse(far), 'met'), true, `a wait on a vector's length is met: ${far}`);
      assert.ok(asNumber(await value('/root/Main', 'pointer:x')) >= 498, far);

      // Written: one axis alone, through the setter, and a copy inside a copy.
      const moved = await call('runtime_invoke', {
        op: 'set',
        nodePath: '/root/Main/Room',
        property: 'position:x',
        value: 77,
      });
      assert.doesNotMatch(moved, /"type": "error"|isError/, moved);
      assert.deepEqual(
        get(JSON.parse(await read('/root/Main/Room', 'position')), 'value'),
        { _type: 'Vector2', x: 77, y: 20 },
        `the axis written moved and the other stayed: ${moved}`,
      );
      const worded = await call('runtime_invoke', {
        op: 'set',
        nodePath: '/root/Main/Room',
        property: 'position:y',
        value: 'wide',
      });
      assert.match(
        worded,
        /position\.y holds float and the value given is String/,
        `an axis holds a number: ${worded}`,
      );
      const guarded = await call('runtime_invoke', {
        op: 'set',
        nodePath: '/root/Main',
        property: 'guarded:y',
        value: 9,
      });
      assert.equal(await value('/root/Main', 'guarded:y'), 9, guarded);
      assert.equal(await value('/root/Main', 'guarded:x'), 1, guarded);
      assert.equal(
        await value('/root/Main', 'guarded_writes'),
        1,
        `the vector went back through its setter once: ${guarded}`,
      );
      const nested = await call('runtime_invoke', {
        op: 'set',
        nodePath: '/root/Main',
        property: 'placed:origin:y',
        value: 60,
      });
      assert.equal(
        await value('/root/Main', 'placed:origin:y'),
        60,
        `a copy inside a copy is put back: ${nested}`,
      );
      assert.equal(await value('/root/Main', 'placed:origin:x'), 5, nested);
      const intoACall = await call('runtime_invoke', {
        op: 'set',
        nodePath: '/root/Main',
        property: 'area():position:x',
        value: 1,
      });
      assert.match(intoACall, /area\(\) is what a call answered, a copy the game keeps nowhere/, intoACall);

      // A number arrives as a float, and converting one truncates, so a value a whole number or a
      // truth would have to cut is refused: 2.5 into an int was stored as 2 and answered as written.
      // An untyped slot keeps it as sent, and a number that fits is written.
      const set = async (nodePath: string, property: string, given: unknown): Promise<string> =>
        await call('runtime_invoke', { op: 'set', nodePath, property, value: given });
      const cutFor = (slot: string, type: string, given: string): RegExp =>
        new RegExp(
          `${slot} holds ${type} and the value given is ${given}, which ${type === 'int' ? 'an int' : 'a bool'} cannot hold without changing it`,
        );
      const cutInt = await set('/root/Main', 'count', 2.5);
      assert.match(cutInt, cutFor('count', 'int', '2\\.5'), cutInt);
      assert.equal(await value('/root/Main', 'count'), 3, 'and the int is left as it was');
      const cutAxis = await set('/root/Main', 'cell:y', 2.5);
      assert.match(cutAxis, cutFor('cell\\.y', 'int', '2\\.5'), cutAxis);
      const cutFlag = await set('/root/Main', 'flag', 0.2);
      assert.match(cutFlag, cutFor('flag', 'bool', '0\\.2'), cutFlag);
      const cutWait = await call('runtime_wait', {
        op: 'until',
        nodePath: '/root/Main',
        property: 'count',
        value: 2.5,
        timeoutMs: 500,
      });
      assert.match(
        cutWait,
        /\/root\/Main\.count holds int and the value to wait for is 2\.5, which an int cannot hold without changing it: waiting on it would answer about a state nobody asked for\./,
        cutWait,
      );
      await set('/root/Main', 'count', 7);
      assert.equal(await value('/root/Main', 'count'), 7, 'a whole number is written');
      await set('/root/Main', 'flag', 1);
      assert.equal(await value('/root/Main', 'flag'), true, 'and 1 is a truth');
      await set('/root/Main', 'loose', 2.5);
      assert.equal(await value('/root/Main', 'loose'), 2.5, 'an untyped slot keeps the fraction as sent');
      const cutArgument = await call('runtime_invoke', {
        op: 'call',
        nodePath: '/root/Main',
        method: 'step',
        args: [2.5],
      });
      assert.match(
        cutArgument,
        /step takes int as argument 1 and was given 2\.5, which an int cannot hold without changing it/,
        cutArgument,
      );
      const stepped = await call('runtime_invoke', {
        op: 'call',
        nodePath: '/root/Main',
        method: 'step',
        args: [2],
      });
      assert.equal(get(JSON.parse(stepped), 'result'), 9, `a whole argument is passed: ${stepped}`);
      // A call on a vector is answered as a vector, with no talk of the elements a list holds.
      const onAVector = await call('runtime_invoke', {
        op: 'call',
        nodePath: '/root/Main/Room',
        method: 'size:length_squared',
      });
      assert.equal(get(JSON.parse(onAVector), 'result'), 130_000, onAVector);
      const notOnAVector = await call('runtime_invoke', {
        op: 'call',
        nodePath: '/root/Main/Room',
        method: 'position:rotated',
      });
      assert.match(
        notOnAVector,
        /position is a Vector2, and rotated\(\) is not one of the calls a path makes on one, which read it and take no arguments: length\(\), /,
        notOnAVector,
      );
      assert.doesNotMatch(notOnAVector, /element/, notOnAVector);
      const withArguments = await call('runtime_invoke', {
        op: 'call',
        nodePath: '/root/Main/Room',
        method: 'size:length',
        args: [1],
      });
      assert.match(withArguments, /size:length\(\) takes no arguments/, withArguments);
      assert.doesNotMatch(withArguments, /element/, withArguments);
      await call('editor_run', { op: 'stop' });
    },
    { realAddon: true, engine },
  );
}

/**
 * A press held for a number of frames is held for exactly that many, counted by the game.
 *
 * game-d acted for as long as the button was held. A press, a 60-frame wait and a release sent as
 * three calls held it for nearly three seconds, the time between the calls included. The game here
 * counts the process frames between seeing each press and seeing its release, a mouse button and a
 * key, the way a held action measures one.
 */
export async function testAPressIsHeldForTheFramesAsked(): Promise<void> {
  const engine = resolveGodotPath();
  if (!engine) {
    if (process.env['GDHARNESS_REQUIRE_GODOT']) {
      throw new Error('GDHARNESS_REQUIRE_GODOT is set and GODOT_PATH names no existing file.');
    }
    console.log('held press regression skipped (Godot not found)');
    return;
  }
  await withAPlayingEditor(
    ({ adapter }) =>
      (tool) =>
        tool === 'playing_status'
          ? { ok: true, playing: false, scenePath: '', debugPort: adapter }
          : { ok: true },
    async ({ server, project }) => {
      writeFileSync(
        join(project, 'main.gd'),
        [
          'extends Node',
          '',
          'var mouse_down: bool = false',
          'var mouse_frames: int = 0',
          'var mouse_held: int = -1',
          'var key_down: bool = false',
          'var key_frames: int = 0',
          'var key_held: int = -1',
          'var action_down: bool = false',
          'var action_frames: int = 0',
          'var action_held: int = -1',
          'var pad_down: bool = false',
          'var pad_frames: int = 0',
          'var pad_held: int = -1',
          'var stick_down: bool = false',
          'var stick_frames: int = 0',
          'var stick_held: int = -1',
          'var stick_value: float = 0.0',
          'var ticks: Dictionary = {"mouse": 0, "key": 0, "action": 0, "pad": 0, "stick": 0}',
          'var ticks_held: Dictionary = {}',
          '',
          '',
          'func _physics_process(_delta: float) -> void:',
          '\tfor named: String in ["mouse", "key", "action", "pad", "stick"]:',
          '\t\tif get(named + "_down"):',
          '\t\t\tticks[named] += 1',
          '',
          '',
          'func _pressed(named: String, down: bool) -> void:',
          '\tif down:',
          '\t\tticks[named] = 0',
          '\telse:',
          '\t\tticks_held[named] = ticks[named]',
          '',
          '',
          'func _input(event: InputEvent) -> void:',
          '\tvar acted: InputEventAction = event as InputEventAction',
          '\tif acted != null and acted.action == &"ui_accept":',
          '\t\taction_down = acted.pressed',
          '\t\t_pressed("action", acted.pressed)',
          '\t\tif acted.pressed:',
          '\t\t\taction_frames = 0',
          '\t\telse:',
          '\t\t\taction_held = action_frames',
          '\tvar pad: InputEventJoypadButton = event as InputEventJoypadButton',
          '\tif pad != null and pad.button_index == JOY_BUTTON_A:',
          '\t\tpad_down = pad.pressed',
          '\t\t_pressed("pad", pad.pressed)',
          '\t\tif pad.pressed:',
          '\t\t\tpad_frames = 0',
          '\t\telse:',
          '\t\t\tpad_held = pad_frames',
          '\tvar stick: InputEventJoypadMotion = event as InputEventJoypadMotion',
          '\tif stick != null and stick.axis == JOY_AXIS_LEFT_X:',
          '\t\tstick_value = stick.axis_value',
          '\t\tvar moved: bool = not is_zero_approx(stick.axis_value)',
          '\t\tif moved != stick_down:',
          '\t\t\tstick_down = moved',
          '\t\t\t_pressed("stick", moved)',
          '\t\t\tif moved:',
          '\t\t\t\tstick_frames = 0',
          '\t\t\telse:',
          '\t\t\t\tstick_held = stick_frames',
          '\tvar button: InputEventMouseButton = event as InputEventMouseButton',
          '\tif button != null and button.button_index == MOUSE_BUTTON_LEFT:',
          '\t\tmouse_down = button.pressed',
          '\t\t_pressed("mouse", button.pressed)',
          '\t\tif button.pressed:',
          '\t\t\tmouse_frames = 0',
          '\t\telse:',
          '\t\t\tmouse_held = mouse_frames',
          '\tvar key: InputEventKey = event as InputEventKey',
          '\tif key != null and key.keycode == KEY_SPACE and not key.echo:',
          '\t\tkey_down = key.pressed',
          '\t\t_pressed("key", key.pressed)',
          '\t\tif key.pressed:',
          '\t\t\tkey_frames = 0',
          '\t\telse:',
          '\t\t\tkey_held = key_frames',
          '',
          '',
          'func _process(_delta: float) -> void:',
          '\tif mouse_down:',
          '\t\tmouse_frames += 1',
          '\tif key_down:',
          '\t\tkey_frames += 1',
          '\tif action_down:',
          '\t\taction_frames += 1',
          '\tif pad_down:',
          '\t\tpad_frames += 1',
          '\tif stick_down:',
          '\t\tstick_frames += 1',
          '',
        ].join('\n'),
      );
      writeFileSync(
        join(project, 'main.tscn'),
        '[gd_scene load_steps=2 format=3]\n\n[ext_resource type="Script" path="res://main.gd" id="1"]\n\n' +
          '[node name="Main" type="Node"]\nscript = ExtResource("1")\n',
      );
      const call = async (name: string, args: Record<string, unknown>): Promise<string> =>
        textOf(await server.request('tools/call', { name, arguments: args }, ENGINE_CALL_TIMEOUT_MS)) ?? '';
      const read = async (property: string): Promise<unknown> =>
        get(
          JSON.parse(await call('runtime_inspect', { op: 'property', nodePath: '/root/Main', property })),
          'value',
        );
      const started = await call('editor_run', {
        projectPath: project,
        op: 'start',
        headless: true,
        args: ['--stay'],
        engineArgs: ['--max-fps', '60'],
        runtimeWaitMs: 30_000,
      });
      assert.match(started, /"listening": true/, started);

      const clicked = await call('runtime_input', { op: 'mouse_click', x: 10, y: 10, holdFrames: 30 });
      assert.match(clicked, /"held_frames": 30/, clicked);
      assert.equal(await read('mouse_held'), 30, `the button was down for the 30 frames asked: ${clicked}`);

      const keyed = await call('runtime_input', { op: 'key', keycode: 'Space', holdFrames: 12 });
      assert.match(keyed, /"held_frames": 12/, keyed);
      assert.equal(await read('key_held'), 12, `the key was down for the 12 frames asked: ${keyed}`);
      const acted = await call('runtime_input', { op: 'action', action: 'ui_accept', holdFrames: 7 });
      assert.match(acted, /"held_frames": 7/, acted);
      assert.equal(await read('action_held'), 7, `the action was down for the 7 frames asked: ${acted}`);
      const padded = await call('runtime_input', { op: 'joypad_button', button: 'a', holdFrames: 9 });
      assert.match(padded, /"held_frames": 9/, padded);
      assert.equal(await read('pad_held'), 9, `the pad button was down for the 9 frames asked: ${padded}`);
      const stuck = await call('runtime_input', {
        op: 'joypad_motion',
        axis: 'left_x',
        value: -1,
        holdFrames: 11,
      });
      assert.match(stuck, /"held_frames": 11/, stuck);
      assert.equal(await read('stick_held'), 11, `the stick was over for the 11 frames asked: ${stuck}`);
      assert.equal(await read('stick_value'), 0, `and let go back to 0: ${stuck}`);
      const centred = await call('runtime_input', {
        op: 'joypad_motion',
        axis: 'left_x',
        value: 0,
        holdFrames: 3,
      });
      assert.match(
        centred,
        /^holdFrames holds an axis away from 0 and then lets it go, so value cannot be 0\.$/,
        centred,
      );
      // Each hold says how long it lasted by the clock and in physics ticks: thirty held in a
      // headless game, which runs them as fast as it can, moved a body for twelve ticks. The ticks
      // are held to the ones the game itself ran while the input was down, not to the clock: the
      // engine runs at most eight a process frame and drops the rest, so a loaded runner held a key
      // for 0.8 seconds and the game ran 39 ticks, not 48. One either way for the frame the press and
      // the release land in, since the hold counts from the call and the game from the event.
      for (const [answer, frames, named] of [
        [clicked, 30, 'mouse'],
        [keyed, 12, 'key'],
        [acted, 7, 'action'],
        [padded, 9, 'pad'],
        [stuck, 11, 'stick'],
      ] as const) {
        const held = get(JSON.parse(answer), 'held_for');
        const seconds = Number(get(held, 'seconds'));
        const ticks = Number(get(held, 'physics_frames'));
        const ran = Number(await read(`ticks_held:${named}`));
        assert.ok(seconds >= (frames - 2) / 60 && seconds < 5, answer);
        assert.ok(
          Number.isInteger(ticks) && ran > 0 && Math.abs(ticks - ran) <= 1,
          `the ${named} hold says ${ticks} ticks and the game ran ${ran} while it was down: ${answer}`,
        );
      }

      // A press sent as two halves with a wait between is held for the time between the calls, and
      // the release says how long that was, so a caller reading only the wait is not misled.
      const halves: [Record<string, unknown>, Record<string, unknown>, string | null][] = [
        [
          { op: 'mouse_click', x: 10, y: 10, pressed: true },
          { op: 'mouse_click', x: 10, y: 10, pressed: false },
          'mouse',
        ],
        [
          { op: 'key', keycode: 'Space', pressed: true },
          { op: 'key', keycode: 'Space', pressed: false },
          'key',
        ],
        [
          { op: 'action', action: 'ui_accept', pressed: true },
          { op: 'action', action: 'ui_accept', pressed: false },
          'action',
        ],
        [
          { op: 'joypad_button', button: 'a', pressed: true },
          { op: 'joypad_button', button: 'a', pressed: false },
          'pad',
        ],
        [
          { op: 'joypad_motion', axis: 'left_x', value: -1 },
          { op: 'joypad_motion', axis: 'left_x', value: 0 },
          'stick',
        ],
        [{ op: 'touch', x: 10, y: 10, pressed: true }, { op: 'touch', x: 10, y: 10, pressed: false }, null],
      ];
      for (const [down, up, named] of halves) {
        const pressed = await call('runtime_input', down);
        assert.equal(
          get(JSON.parse(pressed), 'held_for'),
          null,
          `a press alone has held nothing yet: ${pressed}`,
        );
        const waited = await call('runtime_wait', { op: 'frames', frames: 20 });
        const released = await call('runtime_input', up);
        const held = get(JSON.parse(released), 'held_for');
        const ticks = Number(get(held, 'physics_frames'));
        const waitedFor: unknown = JSON.parse(waited);
        assert.ok(
          Number(get(JSON.parse(released), 'held_frames')) >= Number(get(waitedFor, 'frames')) &&
            Number(get(held, 'seconds')) * 1000 >= Number(get(waitedFor, 'elapsed_ms')),
          `the release counts the wait between the halves: ${released} after ${waited}`,
        );
        if (named !== null) {
          const ran = Number(await read(`ticks_held:${named}`));
          assert.ok(
            Math.abs(ticks - ran) <= 1,
            `the ${named} release says ${ticks} ticks, the game ran ${ran}`,
          );
        }
      }

      const both = await call('runtime_input', { op: 'key', keycode: 'Space', pressed: true, holdFrames: 5 });
      assert.match(
        both,
        /^holdFrames holds a whole press and then lets go, and pressed asks for one half/,
        both,
      );
      assert.equal(await read('key_down'), false, 'and the refused press was never sent');
      await call('editor_run', { op: 'stop' });
    },
    { realAddon: true, engine },
  );
}

/**
 * A whole press is held until a physics tick has run with it down. A headless game with no frame
 * cap runs process frames of a few milliseconds, so a press of one frame ended before
 * _physics_process saw it, and a game polling is_action_pressed there never moved.
 */
export async function testAWholePressIsSeenByAPhysicsTick(): Promise<void> {
  const engine = resolveGodotPath();
  if (!engine) {
    if (process.env['GDHARNESS_REQUIRE_GODOT']) {
      throw new Error('GDHARNESS_REQUIRE_GODOT is set and GODOT_PATH names no existing file.');
    }
    console.log('physics tick press regression skipped (Godot not found)');
    return;
  }
  await withAPlayingEditor(
    ({ adapter }) =>
      (tool) =>
        tool === 'playing_status'
          ? { ok: true, playing: false, scenePath: '', debugPort: adapter }
          : { ok: true },
    async ({ server, project }) => {
      writeFileSync(
        join(project, 'main.gd'),
        [
          'extends Node',
          '',
          'var seen: int = 0',
          '',
          '',
          'func _physics_process(_delta: float) -> void:',
          '\tif Input.is_action_pressed("ui_accept"):',
          '\t\tseen += 1',
          '',
        ].join('\n'),
      );
      writeFileSync(
        join(project, 'main.tscn'),
        '[gd_scene load_steps=2 format=3]\n\n[ext_resource type="Script" path="res://main.gd" id="1"]\n\n' +
          '[node name="Main" type="Node"]\nscript = ExtResource("1")\n',
      );
      const call = async (name: string, args: Record<string, unknown>): Promise<string> =>
        textOf(await server.request('tools/call', { name, arguments: args }, ENGINE_CALL_TIMEOUT_MS)) ?? '';
      const started = await call('editor_run', {
        projectPath: project,
        op: 'start',
        headless: true,
        args: ['--stay'],
        runtimeWaitMs: 30_000,
      });
      assert.match(started, /"listening": true/, started);
      const presses = 8;
      for (let press = 0; press < presses; press += 1) {
        const answer = await call('runtime_input', { op: 'action', action: 'ui_accept' });
        const parsed: unknown = JSON.parse(answer);
        assert.ok(Number(get(get(parsed, 'held_for'), 'physics_frames')) >= 1, answer);
        assert.ok(Number(get(parsed, 'held_frames')) >= 1, answer);
      }
      const seen = get(
        JSON.parse(
          await call('runtime_inspect', { op: 'property', nodePath: '/root/Main', property: 'seen' }),
        ),
        'value',
      );
      assert.ok(
        Number(seen) >= presses,
        `_physics_process saw ${String(seen)} ticks of ${String(presses)} presses`,
      );
      await call('editor_run', { op: 'stop' });
    },
    { realAddon: true, engine },
  );
}

/**
 * An engine singleton is called, written and read the way a node is, and one that acts on the
 * machine is refused.
 *
 * Asked for to read the engine's own render timings, which live on RenderingServer rather than on
 * any node: runtime_invoke answered "Node not found: RenderingServer", and the way left was an
 * autoload added to the game to print them. OS is the closest thing that must not pass: a singleton
 * like the others, which runs programs.
 */
export async function testAnEngineSingletonIsReachedAndOSIsNot(): Promise<void> {
  const engine = resolveGodotPath();
  if (!engine) {
    if (process.env['GDHARNESS_REQUIRE_GODOT']) {
      throw new Error('GDHARNESS_REQUIRE_GODOT is set and GODOT_PATH names no existing file.');
    }
    console.log('singleton regression skipped (Godot not found)');
    return;
  }
  await withAPlayingEditor(
    ({ adapter }) =>
      (tool) =>
        tool === 'playing_status'
          ? { ok: true, playing: false, scenePath: '', debugPort: adapter }
          : { ok: true },
    async ({ server, project }) => {
      writeFileSync(join(project, 'main.gd'), 'extends Node\n');
      writeFileSync(
        join(project, 'main.tscn'),
        '[gd_scene load_steps=2 format=3]\n\n[ext_resource type="Script" path="res://main.gd" id="1"]\n\n' +
          '[node name="Main" type="Node"]\nscript = ExtResource("1")\n',
      );
      const call = async (name: string, args: Record<string, unknown>): Promise<string> =>
        textOf(await server.request('tools/call', { name, arguments: args }, ENGINE_CALL_TIMEOUT_MS)) ?? '';
      const started = await call('editor_run', {
        projectPath: project,
        op: 'start',
        headless: true,
        args: ['--stay'],
        runtimeWaitMs: 30_000,
      });
      assert.match(started, /"listening": true/, started);

      const frames = async (): Promise<number> => {
        const answered = await call('runtime_invoke', {
          op: 'call',
          nodePath: 'Engine',
          method: 'get_process_frames',
        });
        assert.match(answered, /^\{/, `Engine is called rather than refused: ${answered}`);
        return asNumber(get(JSON.parse(answered), 'result'), answered);
      };
      const before = await frames();
      await call('runtime_wait', { op: 'frames', frames: 10 });
      const after = await frames();
      assert.ok(after >= before + 10, `Engine's frame count, read twice, grows: ${before} then ${after}`);
      // The game's own time, which a headless game's frames are no measure of.
      const waited = await call('runtime_wait', { op: 'seconds', seconds: 0.5 });
      assert.match(waited, /^\{/, `the game waits seconds: ${waited}`);
      const halfASecond = JSON.parse(waited) as unknown;
      // A timer counts whole frame steps, and its first includes the part of its frame before it
      // was made. On a loaded macOS runner that part ran past 50 ms, so half a second of game time
      // ended after 448 ms of the clock. A wait that never waited answers within one frame.
      assert.ok(
        Number(get(halfASecond, 'elapsed_ms')) >= 250 &&
          Number(get(halfASecond, 'process_frames')) > 0 &&
          get(halfASecond, 'seconds') === 0.5,
        `half a second of game time passes: ${JSON.stringify(halfASecond)}`,
      );
      const tooLong = await call('runtime_wait', { op: 'seconds', seconds: 200 });
      assert.match(tooLong, /^runtime_wait takes seconds of 120 or less, not 200\./, tooLong);
      await call('runtime_invoke', { op: 'set', nodePath: 'Engine', property: 'time_scale', value: 0.001 });
      const tooSlow = await call('runtime_wait', { op: 'seconds', seconds: 1 });
      assert.match(
        tooSlow,
        /^seconds 1 of game time takes longer than the 120 real seconds a wait may take at Engine\.time_scale 0\.001\./,
        tooSlow,
      );
      await call('runtime_invoke', { op: 'set', nodePath: 'Engine', property: 'time_scale', value: 1 });

      const written = await call('runtime_invoke', {
        op: 'set',
        nodePath: 'Engine',
        property: 'max_fps',
        value: 7,
      });
      assert.match(written, /"new_value": 7|"value": 7/, written);
      const readBack = JSON.parse(
        await call('runtime_inspect', { op: 'property', nodePath: 'Engine', property: 'max_fps' }),
      ) as unknown;
      assert.equal(get(readBack, 'value'), 7, JSON.stringify(readBack));
      const monitor = JSON.parse(
        await call('runtime_inspect', {
          op: 'property',
          nodePath: 'Performance',
          property: 'get_monitor(0)',
        }),
      ) as unknown;
      assert.equal(
        typeof get(monitor, 'value'),
        'number',
        `a Performance monitor is read: ${JSON.stringify(monitor)}`,
      );
      // The game's own actions, which a key rebinding screen changes.
      await call('runtime_invoke', {
        op: 'call',
        nodePath: 'InputMap',
        method: 'add_action',
        args: ['rebound'],
      });
      const bound = await call('runtime_invoke', {
        op: 'call',
        nodePath: 'InputMap',
        method: 'has_action',
        args: ['rebound'],
      });
      assert.match(bound, /^\{/, `InputMap is called rather than refused: ${bound}`);
      assert.equal(get(JSON.parse(bound), 'result'), true, `InputMap is reached: ${bound}`);
      // What the game sees of its actions is read, and nothing of Input that moves the pointer.
      const pressed = await call('runtime_invoke', {
        op: 'call',
        nodePath: 'Input',
        method: 'is_action_pressed',
        args: ['rebound'],
      });
      assert.match(pressed, /^\{/, `Input is called to read rather than refused: ${pressed}`);
      assert.equal(get(JSON.parse(pressed), 'result'), false, pressed);
      const strength = JSON.parse(
        await call('runtime_inspect', {
          op: 'property',
          nodePath: 'Input',
          property: 'get_action_strength("rebound")',
        }),
      ) as unknown;
      assert.equal(get(strength, 'value'), 0, `an action's strength is read: ${JSON.stringify(strength)}`);
      const warped = await call('runtime_invoke', {
        op: 'call',
        nodePath: 'Input',
        method: 'warp_mouse',
        args: [{ x: 0, y: 0 }],
      });
      assert.match(
        warped,
        /^Input can only be read, through runtime_inspect property or a runtime_invoke call of a method starting is_, get_ or has_, such as is_action_pressed\("jump"\) or get_action_strength\("move_left"\)\. warp_mouse is not one of those\. /,
        warped,
      );
      const walked = await call('runtime_inspect', {
        op: 'property',
        nodePath: 'Input',
        property: 'warp_mouse(0)',
      });
      assert.match(walked, /^Input can only be read.*\. warp_mouse is not one of those\./, walked);
      const captured = await call('runtime_invoke', {
        op: 'set',
        nodePath: 'Input',
        property: 'mouse_mode',
        value: 2,
      });
      assert.match(
        captured,
        /^Input can only be read.*\)\. The rest of it acts on the real pointer\./,
        captured,
      );

      const refused = await call('runtime_invoke', { op: 'call', nodePath: 'OS', method: 'get_name' });
      assert.match(
        refused,
        /^OS is an engine singleton\. The ones that can be reached are Engine, Performance, RenderingServer.*InputMap, and Input for reads only\./,
        refused,
      );
      await call('editor_run', { op: 'stop' });
    },
    { realAddon: true, engine },
  );
}

/**
 * A headless run asked for its accessibility tree is told everything the read needs at once.
 *
 * It was told only to start with headless: false, so a caller started a windowed run and was then
 * refused again for the --accessibility flag. Rendered both ways: a project at the default Auto
 * is told about the flag too, and one at Always Active is told about the window alone.
 */
export async function testAHeadlessAccessibilityReadNamesWhatItNeeds(): Promise<void> {
  const engine = resolveGodotPath();
  if (!engine) {
    if (process.env['GDHARNESS_REQUIRE_GODOT']) {
      throw new Error('GDHARNESS_REQUIRE_GODOT is set and GODOT_PATH names no existing file.');
    }
    console.log('headless accessibility regression skipped (Godot not found)');
    return;
  }
  await withAPlayingEditor(
    ({ adapter }) =>
      (tool) =>
        tool === 'playing_status'
          ? { ok: true, playing: false, scenePath: '', debugPort: adapter }
          : { ok: true },
    async ({ server, project }) => {
      writeFileSync(join(project, 'main.gd'), 'extends Node\n');
      writeFileSync(
        join(project, 'main.tscn'),
        '[gd_scene load_steps=2 format=3]\n\n[ext_resource type="Script" path="res://main.gd" id="1"]\n\n' +
          '[node name="Main" type="Node"]\nscript = ExtResource("1")\n',
      );
      const asked = async (): Promise<string> => {
        const started = await server.request(
          'tools/call',
          {
            name: 'editor_run',
            arguments: {
              projectPath: project,
              op: 'start',
              headless: true,
              args: ['--stay'],
              runtimeWaitMs: 30_000,
            },
          },
          ENGINE_CALL_TIMEOUT_MS,
        );
        assert.equal(get(parseTextContent(started), 'runtime', 'listening'), true, textOf(started) ?? '');
        const said =
          textOf(
            await server.request(
              'tools/call',
              { name: 'runtime_inspect', arguments: { op: 'accessibility' } },
              ENGINE_CALL_TIMEOUT_MS,
            ),
          ) ?? '';
        await stopItsRun(server);
        return said;
      };

      const atAuto = await asked();
      assert.match(
        atAuto,
        /^A headless run has no window, so a screen reader is told nothing: start the run with headless: false and engineArgs \["--accessibility", "always"\], since this project's accessibility\/general\/accessibility_support is auto/,
        atAuto,
      );
      const settings = join(project, 'project.godot');
      writeFileSync(
        settings,
        `${readFileSync(settings, 'utf8')}\n[accessibility]\n\ngeneral/accessibility_support=1\n`,
      );
      const atAlways = await asked();
      assert.match(
        atAlways,
        /^A headless run has no window, so a screen reader is told nothing: start the run with headless: false\.$/m,
        atAlways,
      );
    },
    { realAddon: true, engine },
  );
}

/**
 * physics_steps_per_second is the steps the engine took, not the rate the project asks for.
 *
 * Downstream a game drew sixty frames a second while its physics stepped a tenth as often, and fps,
 * frame_time and physics_time all read as a healthy game. Here the game is held to one step a frame
 * with frames of over 50ms, so it takes about a third of the sixty steps it asks for. Then it is
 * let go at 30 frames a second, where it takes two steps a frame, so the reading is above the
 * frame rate and cannot be the frames counted under another name.
 */
export async function testThePhysicsRateIsTheStepsTaken(): Promise<void> {
  const engine = resolveGodotPath();
  if (!engine) {
    if (process.env['GDHARNESS_REQUIRE_GODOT']) {
      throw new Error('GDHARNESS_REQUIRE_GODOT is set and GODOT_PATH names no existing file.');
    }
    console.log('physics rate regression skipped (Godot not found)');
    return;
  }
  await withAPlayingEditor(
    ({ adapter }) =>
      (tool) =>
        tool === 'playing_status'
          ? { ok: true, playing: false, scenePath: '', debugPort: adapter }
          : { ok: true },
    async ({ server, project }) => {
      writeFileSync(
        join(project, 'main.gd'),
        'extends Node\n\nvar slow: bool = true:\n\tset(value):\n\t\tslow = value\n' +
          '\t\tEngine.max_physics_steps_per_frame = 1 if value else 8\n\n\n' +
          'func _ready() -> void:\n\tEngine.max_physics_steps_per_frame = 1\n\n\n' +
          'func _process(_delta: float) -> void:\n\tif slow:\n\t\tOS.delay_msec(50)\n',
      );
      writeFileSync(
        join(project, 'main.tscn'),
        '[gd_scene load_steps=2 format=3]\n\n[ext_resource type="Script" path="res://main.gd" id="1"]\n\n' +
          '[node name="Main" type="Node"]\nscript = ExtResource("1")\n',
      );
      const call = async (name: string, args: Record<string, unknown>): Promise<unknown> =>
        parseTextContent(
          await server.request('tools/call', { name, arguments: args }, ENGINE_CALL_TIMEOUT_MS),
        );
      const started = await call('editor_run', {
        projectPath: project,
        op: 'start',
        headless: true,
        args: ['--stay'],
        engineArgs: ['--max-fps', '30'],
        runtimeWaitMs: 30_000,
      });
      assert.equal(get(started, 'runtime', 'listening'), true, JSON.stringify(started));
      const measure = async (): Promise<{ read: (name: string) => number; shown: string }> => {
        // More than the window, so it holds no frame from before.
        await call('runtime_wait', { op: 'frames', frames: 130 });
        const metrics = await call('runtime_inspect', { op: 'metrics' });
        return {
          read: (name) => asNumber(get(metrics, 'data', name), JSON.stringify(metrics)),
          shown: JSON.stringify(metrics),
        };
      };

      const held = await measure();
      assert.equal(held.read('physics_ticks_per_second'), 60, held.shown);
      assert.equal(held.read('max_physics_steps_per_frame'), 1, held.shown);
      assert.equal(held.read('time_scale'), 1, held.shown);
      const heldFps = 1 / held.read('frame_time');
      assert.ok(heldFps < 20, `the frames are held past 50ms: ${held.shown}`);
      assert.ok(
        held.read('physics_steps_per_second') > heldFps * 0.8 &&
          held.read('physics_steps_per_second') < heldFps * 1.2,
        `one step a frame is what was taken, not the sixty asked for: ${held.shown}`,
      );

      await call('runtime_invoke', { op: 'set', nodePath: '/root/Main', property: 'slow', value: false });
      const free = await measure();
      assert.equal(free.read('max_physics_steps_per_frame'), 8, free.shown);
      const freeFps = 1 / free.read('frame_time');
      assert.ok(
        free.read('physics_steps_per_second') > 50 && free.read('physics_steps_per_second') < 70,
        `sixty steps a second once nothing holds them: ${free.shown}`,
      );
      assert.ok(
        free.read('physics_steps_per_second') > freeFps * 1.5,
        `two steps to each of the ${freeFps.toFixed(1)} frames a second, not the frames: ${free.shown}`,
      );
      await call('editor_run', { op: 'stop' });
    },
    { realAddon: true, engine },
  );
}

/**
 * A play through a debug adapter another process holds is refused, every time it is asked.
 *
 * The owner of the adapter's port is asked once per connection, and a pass is what is remembered.
 * A refusal must not be: the editor here says it is a process that does not hold the port, so each
 * start has to ask and refuse again, name both processes, and never have the editor play.
 */
export async function testAPlayThroughAnotherProcesssAdapterIsRefusedEachTime(): Promise<void> {
  const other = process.ppid;
  let plays = 0;
  await withAPlayingEditor(
    ({ adapter }) =>
      (tool) => {
        if (tool === 'play_scene') {
          plays += 1;
          return { ok: true, playing: true, scenePath: 'res://main.tscn', debugPort: adapter };
        }
        if (tool === 'playing_status') {
          return { ok: true, playing: false, scenePath: '', debugPort: adapter };
        }
        return { ok: true };
      },
    async ({ start }) => {
      for (const attempt of [1, 2]) {
        const refused = await start(1_000);
        assert.match(
          text(get(refused.answer, 'refused')),
          new RegExp(
            `belongs to process ${process.pid}, and the editor on this server's bridge is process ${other}\\.`,
          ),
          `start ${attempt} should be refused: ${JSON.stringify(refused.answer)}`,
        );
      }
      assert.equal(plays, 0, 'and the editor is never asked to play');
    },
    { editorPid: other },
  );
}
