import assert from 'node:assert/strict';
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { SLOT_COUNT_VARIABLE } from '../../src/engine-slots.js';
import { runRecordPath } from '../../src/run-record.js';
import { announcedSince, RUNTIME_PROTOCOL } from '../../src/runtime-announcements.js';
import { chooseRuntime } from '../../src/runtime-choice.js';
import { runtimeDirectory } from '../../src/runtime-directories.js';
import { SERVER_VERSION } from '../../src/server-version.js';
import { RUNTIME_AUTOLOAD, RUNTIME_SCRIPT, shippedRuntimeDigest } from '../../src/setup.js';
import { spawnHidden } from '../../src/spawn.js';
import { asArray, asNumber, get, text } from '../support/json.js';
import { textOf } from '../support/json-rpc.js';
import { jsonOf } from '../support/regression/other-project-editor.js';
import { ENGINE_CALL_TIMEOUT_MS } from '../support/regression/played-games.js';
import { standInEngine } from '../support/regression/playing-editor.js';
import { resolveGodotPath } from '../support/regression/scene-projects.js';
import { withStdioServer } from '../support/regression/stdio-server.js';
import { ServerProcess } from '../support/server.js';
import { slotCountForEngines } from '../support/slots.js';
import { sweep } from '../support/sweep.js';

function withoutRuntimeDir(variables: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const copy = { ...variables };
  delete copy['GDHARNESS_RUNTIME_DIR'];
  return copy;
}

export async function testATestServerWritesWhereNoRealRunIs(): Promise<void> {
  const project = mkdtempSync(join(tmpdir(), 'gdharness-isolation-'));
  const shared = runRecordPath(project, runtimeDirectory(withoutRuntimeDir(process.env)));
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
  const elsewhere = mkdtempSync(join(tmpdir(), 'gdharness-not-this-project-'));
  writeFileSync(
    join(elsewhere, 'project.godot'),
    '; Engine configuration file.\nconfig_version=5\n\n[application]\nconfig/name="Elsewhere"\n' +
      'run/main_scene="res://main.tscn"\n',
  );
  writeFileSync(join(elsewhere, 'main.tscn'), '[gd_scene format=3]\n\n[node name="Main" type="Node"]\n');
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
    for (const op of ['stop', 'wait', 'profile']) {
      assert.match(
        await call('editor_run', { op, projectPath: elsewhere }),
        /The run this server holds is of .*, not .*gdharness-not-this-project-\w+, so nothing was/,
        `${op} naming another project is refused`,
      );
    }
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
      // already gone
    }
    await server.stop();
    sweep(project);
    sweep(runtimeDir);
    sweep(elsewhere);
  }
}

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
