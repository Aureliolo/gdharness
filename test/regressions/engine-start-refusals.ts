import assert from 'node:assert/strict';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, realpathSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { spawnSyncHidden } from '../../src/spawn.js';
import { crashingEngine } from '../support/crashing-engine.js';
import { asArray, assertHolds, get } from '../support/json.js';
import { ENGINE_CALL_TIMEOUT_MS } from '../support/regression/played-games.js';
import { commandTestEngines } from '../support/regression/run-results.js';
import { writeTree } from '../support/regression/scene-trees.js';
import { withStdioServer } from '../support/regression/stdio-server.js';
import { commandTestProject } from '../support/regression/test-command-projects.js';
import { sweep } from '../support/sweep.js';

export async function testAHelperFailureIsAnsweredAtOnceWithItsReasonByABootCheck(): Promise<void> {
  if (process.platform !== 'win32') {
    return;
  }
  const scratch = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-helper-failure-'));
  const engine = join(scratch, 'engine dir', 'godot engine.exe');
  const user = process.env['USERNAME'] ?? '';
  try {
    mkdirSync(dirname(engine));
    cpSync(await crashingEngine(), engine);
    const project = join(scratch, 'project');
    writeTree(project, {
      'project.godot':
        'config_version=5\n\n[application]\nconfig/name="Failure"\nrun/main_scene="res://main.tscn"\n',
      'main.tscn': '[gd_scene format=3]\n\n[node name="Main" type="Node"]\n',
    });
    await withStdioServer(
      async (call) => {
        const check = async (): Promise<{ said: unknown; ms: number }> => {
          const began = Date.now();
          const said: unknown = JSON.parse(
            await call(
              'editor_run',
              { projectPath: project, op: 'check', frames: 10, timeoutMs: 60_000 },
              ENGINE_CALL_TIMEOUT_MS,
            ),
          );
          return { said, ms: Date.now() - began };
        };
        const first = await check();
        assert.equal(
          get(first.said, 'booted'),
          true,
          `the engine boots before it is denied: ${JSON.stringify(first.said)}`,
        );
        const acl = spawnSyncHidden('icacls', [engine, '/deny', `${user}:(X)`], { encoding: 'utf8' });
        assert.equal(acl.status, 0, `the engine is made unstartable: ${acl.stdout}${acl.stderr}`);
        const failed = await check();
        const answer = JSON.stringify(failed.said);
        assert.ok(
          failed.ms < 30_000,
          `the boot check answers at once, not at its limit: ${String(failed.ms)} ms`,
        );
        assert.equal(get(failed.said, 'hung'), false, `and does not call it a hang: ${answer}`);
        assert.match(
          answer,
          /could not be started: CreateProcessW .*Access is denied/u,
          `and says why: ${answer}`,
        );
        assert.equal(
          get(failed.said, 'exitCode'),
          null,
          `an engine that never ran has no exit code, and the helper's is not its: ${answer}`,
        );
      },
      { GODOT_PATH: engine },
    );
  } finally {
    spawnSyncHidden('icacls', [engine, '/remove:d', user], { encoding: 'utf8' });
    sweep(scratch);
  }
}

export async function testATestRunsEngineThatCannotBeStartedIsAnsweredAtOnce(): Promise<void> {
  const engines = commandTestEngines();
  if (engines === null || process.platform !== 'win32') {
    return;
  }
  const { project, slots, checkouts } = commandTestProject(engines.godotPath, engines.gdunit);
  const scratch = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-test-denied-'));
  const engine = join(scratch, 'engine dir', 'godot engine.exe');
  const marker = join(project, 'marker');
  try {
    mkdirSync(dirname(engine));
    cpSync(await crashingEngine(), engine);
    await withStdioServer(
      async (_call, request) => {
        const response = await request(
          'tools/call',
          {
            name: 'project_test',
            arguments: { projectPath: project, path: 'res://tests/ok_test.gd', timeoutMs: 60_000 },
          },
          ENGINE_CALL_TIMEOUT_MS * 3,
        );
        const blocks = asArray(get(response, 'result', 'content')).map((block) => String(get(block, 'text')));
        const said = blocks.join('\n');
        assert.doesNotMatch(said, /exit code 1\b/u, `and names no exit code of the helper's: ${said}`);
        const answered = JSON.parse(blocks.find((one) => one.trimStart().startsWith('{')) ?? '{}') as unknown;
        assert.equal(
          get(answered, 'hung'),
          false,
          `the test run is not left to its limit and called a hang: ${said}`,
        );
        assert.match(
          said,
          /could not be started: CreateProcessW .*Access is denied/u,
          `and says why, from the test engine's own start: ${said}`,
        );
        assert.doesNotMatch(said, /refresh_class_cache|import failed/u, `not from an earlier step: ${said}`);
        assert.equal(get(answered, 'exitCode'), null, `with no exit code, the engine never ran: ${said}`);
      },
      {
        GODOT_PATH: engine,
        GDH_REAL_ENGINE: engines.godotPath,
        GDH_CRASH_MARKER: marker,
        GDH_DENY_AFTER: '4',
      },
    );
  } finally {
    spawnSyncHidden('icacls', [engine, '/remove:d', process.env['USERNAME'] ?? ''], { encoding: 'utf8' });
    sweep(project, slots, checkouts, scratch);
  }
}

export async function testAHelperThatCannotBeRunLeavesNoScratchFolder(): Promise<void> {
  if (process.platform !== 'win32') {
    return;
  }
  const scratch = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-helper-denied-'));
  const temp = join(scratch, 'temp');
  const engine = join(scratch, 'engine dir', 'godot engine.exe');
  const user = process.env['USERNAME'] ?? '';
  const helper = (): string | undefined =>
    readdirSync(temp).find((name) => /^gdharness-desktop-[0-9a-f]+\.exe$/u.test(name));
  try {
    mkdirSync(temp);
    mkdirSync(dirname(engine));
    cpSync(await crashingEngine(), engine);
    const project = join(scratch, 'project');
    writeTree(project, {
      'project.godot':
        'config_version=5\n\n[application]\nconfig/name="Denied"\nrun/main_scene="res://main.tscn"\n',
      'main.tscn': '[gd_scene format=3]\n\n[node name="Main" type="Node"]\n',
    });
    await withStdioServer(
      async (call) => {
        const first = await call(
          'editor_run',
          { projectPath: project, op: 'check', frames: 10 },
          ENGINE_CALL_TIMEOUT_MS,
        );
        assertHolds(first, { booted: true }, `the first start runs, and compiles the helper: ${first}`);
        const program = helper();
        assert.ok(
          program !== undefined,
          `the helper is in the server's temp folder: ${readdirSync(temp).join(' ')}`,
        );
        const acl = spawnSyncHidden('icacls', [join(temp, program), '/deny', `${user}:(X)`], {
          encoding: 'utf8',
        });
        assert.equal(acl.status, 0, `the helper is made unrunnable: ${acl.stdout}${acl.stderr}`);
      },
      { GODOT_PATH: engine, TEMP: temp, TMP: temp },
    );
    await withStdioServer(
      async (call) => {
        const check = async (): Promise<string> =>
          await call('editor_run', { projectPath: project, op: 'check', frames: 10 }, ENGINE_CALL_TIMEOUT_MS);
        const refused = await check();
        assert.doesNotMatch(refused, /defect|does not handle/iu, `no defect banner: ${refused}`);
        assert.match(
          refused,
          /the desktop helper could not be run: .*gdharness-desktop-[0-9a-f]+\.exe/u,
          `the helper's path and the system's reason: ${refused}`,
        );
        assertHolds(refused, { exitCode: null }, `and no exit code: ${refused}`);
        for (let again = 0; again < 2; again += 1) {
          await check();
        }
        const own = { env: { ...process.env, TEMP: temp, TMP: temp }, encoding: 'utf8' as const };
        const run = spawnSyncHidden(
          process.execPath,
          [join(process.cwd(), 'test', 'support', 'run-engine-once.ts')],
          { ...own, timeout: 120_000 },
        );
        const ranOnce: unknown = JSON.parse(run.stdout.trim().split('\n').at(-1) ?? '{}');
        assert.equal(get(ranOnce, 'exitCode'), null, `a headless start has no exit code: ${run.stdout}`);
        assert.match(
          String(get(ranOnce, 'failure')),
          /^the desktop helper could not be run: .*gdharness-desktop-[0-9a-f]+\.exe/u,
          `and names the helper and the reason: ${run.stdout}${run.stderr}`,
        );
        const launched = spawnSyncHidden(process.execPath, [resolve('build', 'keeper.js'), 'launch'], {
          ...own,
          input: JSON.stringify({
            command: engine,
            args: [],
            envChanges: {},
            run: { transcript: join(scratch, 'run.log'), startedAt: Date.now(), projectPath: scratch },
          }),
          timeout: 120_000,
        });
        assert.match(
          launched.stdout,
          /^error the desktop helper could not be run: .*gdharness-desktop-[0-9a-f]+\.exe/u,
          `the launcher says the same: ${launched.stdout}${launched.stderr}`,
        );
        const left = readdirSync(temp).filter((name) => /^gdharness-desktop-\d+-/u.test(name));
        assert.deepEqual(left, [], 'no scratch folder is left behind three failed starts');
      },
      { GODOT_PATH: engine, TEMP: temp, TMP: temp },
    );
  } finally {
    const program = existsSync(temp) ? helper() : undefined;
    if (program !== undefined) {
      spawnSyncHidden('icacls', [join(temp, program), '/remove:d', user], { encoding: 'utf8' });
    }
    sweep(scratch);
  }
}
