import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import {
  cpSync,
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
import { listenForTheServer } from '../../src/keeper-channel.js';
import { readLatestRun, runRecordPath } from '../../src/run-record.js';
import { asNumber, asObject, get, text } from '../support/json.js';
import { parseTextContent, textOf } from '../support/json-rpc.js';
import { MetProcesses } from '../support/met.js';
import { killTheTree } from '../support/regression/other-project-editor.js';
import { ENGINE_CALL_TIMEOUT_MS, WINDOWED_BOOT_MS } from '../support/regression/played-games.js';
import { resolveGodotPath } from '../support/regression/scene-projects.js';
import { delay, isAlive, sweepAKeeperCase } from '../support/regression/waiting.js';
import { ServerProcess } from '../support/server.js';
import { sweep } from '../support/sweep.js';

export async function testAMetNumberIsTheProcessUnderItNow(): Promise<void> {
  const pid = process.pid;
  const answering = (answers: (number | undefined)[]): MetProcesses => {
    let asked = 0;
    return new MetProcesses(async (pids) => {
      const start = answers[Math.min(asked, answers.length - 1)];
      asked += 1;
      return await Promise.resolve(
        new Map(start === undefined ? [] : pids.map((one): [number, number] => [one, start])),
      );
    });
  };

  const reused = answering([100, 100, 200, 200, 200]);
  await reused.meet(pid);
  assert.equal(await reused.runs(pid), true, 'the process met runs');
  assert.equal(await reused.runs(pid), false, 'another process under the number is not the one met');
  await reused.meet(pid);
  assert.equal(await reused.runs(pid), true, 'met again, the number is the process under it now');

  const askedAgain = answering([undefined, 400]);
  await askedAgain.meet(pid);
  assert.equal(await askedAgain.runs(pid), true, 'a start the platform did not give is asked for again');

  const neverSaid = answering([undefined, undefined, 300]);
  await neverSaid.meet(pid);
  assert.equal(
    await neverSaid.runs(pid),
    'unsaid',
    'a process met with no start is neither running nor gone',
  );
  assert.equal(await neverSaid.gone(pid), false, 'and is not taken for gone while its number runs');
}

export async function testAStopGoesThroughTheKeeper(): Promise<void> {
  const godotPath = resolveGodotPath();
  if (!godotPath) {
    if (process.env['GDHARNESS_REQUIRE_GODOT']) {
      throw new Error('GDHARNESS_REQUIRE_GODOT is set and GODOT_PATH names no existing file.');
    }
    console.log('stop through the keeper regression skipped (Godot not found)');
    return;
  }
  const project = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-through-keeper-'));
  const runtime = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-through-keeper-rt-'));
  const env = { GODOT_PATH: godotPath, GDHARNESS_PROJECT: project, GDHARNESS_RUNTIME_DIR: runtime };
  const servers: ServerProcess[] = [];
  const games = new MetProcesses();
  const serve = async (extra: Record<string, string> = {}): Promise<ServerProcess> => {
    const server = new ServerProcess({ env: { ...env, ...extra } });
    servers.push(server);
    await server.initialize('regression-test');
    return server;
  };
  const start = async (server: ServerProcess, headless: boolean): Promise<number> => {
    const started = await server.request(
      'tools/call',
      {
        name: 'editor_run',
        arguments: { projectPath: project, op: 'start', headless, runtimeWaitMs: WINDOWED_BOOT_MS },
      },
      WINDOWED_BOOT_MS + ENGINE_CALL_TIMEOUT_MS,
    );
    const answer = parseTextContent(started);
    assert.equal(get(answer, 'runtime', 'listening'), true, `the game should announce: ${textOf(started)}`);
    const game = asNumber(get(answer, 'runtime', 'pid'));
    await games.meet(game);
    return game;
  };
  const note = (): Record<string, unknown> =>
    asObject(JSON.parse(readFileSync(runRecordPath(project, runtime), 'utf8')), 'the run record');
  const status = async (server: ServerProcess): Promise<unknown> =>
    parseTextContent(
      await server.request('tools/call', { name: 'editor_status', arguments: {} }, ENGINE_CALL_TIMEOUT_MS),
    );
  const stop = async (server: ServerProcess, game: number, logged: string): Promise<void> => {
    const asked = Date.now();
    const answered = await server.request(
      'tools/call',
      { name: 'editor_run', arguments: { op: 'stop', graceful: false } },
      ENGINE_CALL_TIMEOUT_MS,
    );
    assert.equal(
      get(parseTextContent(answered), 'stopped'),
      true,
      `the stop ends pid ${game}: ${textOf(answered)}`,
    );
    assert.equal(
      get(parseTextContent(answered), 'endedThrough'),
      logged.includes('through the keeper') ? 'keeper' : 'signal',
      `the answer says how: ${textOf(answered)}`,
    );
    const read = await server.request('tools/call', { name: 'editor_output', arguments: {} });
    const output = textOf(read) ?? '';
    assert.ok(output.includes(logged), `the run says how it was ended, ${logged}: ${output}`);
    const ended = Date.parse(String(get(parseTextContent(read), 'endedAt')));
    assert.ok(ended >= asked && ended <= Date.now(), `the run says when the stop ended it: ${output}`);
    assert.equal(await games.gone(game, 10_000), true, `pid ${game} should be gone`);
  };
  const replace = async (server: ServerProcess): Promise<void> => {
    const pid = server.child.pid;
    assert.ok(pid !== undefined, 'the server should have a pid');
    await killTheTree(pid);
    for (let waited = 0; waited < 10_000 && isAlive(pid); waited += 50) {
      await delay(50);
    }
    assert.equal(isAlive(pid), false, `the replaced server, pid ${pid}, has gone`);
  };
  try {
    writeFileSync(
      join(project, 'project.godot'),
      '; Engine configuration file.\nconfig_version=5\n\n[application]\nconfig/name="Through the keeper"\n' +
        'run/main_scene="res://main.tscn"\n\n[autoload]\n\n' +
        'GdharnessRuntime="*res://addons/gdharness_runtime/runtime_autoload.gd"\n\n' +
        '[rendering]\n\nrenderer/rendering_method="gl_compatibility"\n',
    );
    writeFileSync(join(project, 'main.tscn'), '[gd_scene format=3]\n\n[node name="Main" type="Node"]\n');
    cpSync(
      join('src', 'godot', 'addons', 'gdharness_runtime'),
      join(project, 'addons', 'gdharness_runtime'),
      {
        recursive: true,
      },
    );

    const first = await serve();
    assert.equal(get(await status(first), 'game', 'run'), null, 'a status with no run names none');
    const kept = await start(first, true);
    assert.deepEqual(
      [readLatestRun(project, runtime)?.pid, resolve(readLatestRun(project, runtime)?.projectPath ?? '')],
      [kept, resolve(project)],
      'a spawned run is written down as the latest started',
    );
    assert.equal(typeof note()['keeper'], 'string', `the note names the keeper: ${JSON.stringify(note())}`);
    await replace(first);
    assert.ok(isAlive(kept), `the run outlives its server: pid ${kept}`);
    const second = await serve();
    const adopted = get(await status(second), 'game', 'run');
    assert.equal(get(adopted, 'pid'), kept, `the status names the adopted run: ${JSON.stringify(adopted)}`);
    assert.equal(get(adopted, 'adopted'), true, `and says it was adopted: ${JSON.stringify(adopted)}`);
    assert.equal(
      resolve(String(get(adopted, 'project'))).toLowerCase(),
      resolve(project).toLowerCase(),
      `and whose project it is: ${JSON.stringify(adopted)}`,
    );
    await stop(second, kept, `gdharness ended pid ${kept} through the keeper holding it.`);

    const unanswered = await start(second, true);
    await replace(second);
    const nobody =
      process.platform === 'win32'
        ? `\\\\.\\pipe\\gdharness-keeper-${randomUUID()}`
        : join(runtime, 'nobody.sock');
    writeFileSync(runRecordPath(project, runtime), JSON.stringify({ ...note(), keeper: nobody }), 'utf8');
    const third = await serve();
    await stop(
      third,
      unanswered,
      `gdharness ended pid ${unanswered}, which the operating system described as`,
    );

    const earlier = await start(third, true);
    const own = get(await status(third), 'game', 'run');
    assert.equal(get(own, 'pid'), earlier, `the status names the run it started: ${JSON.stringify(own)}`);
    assert.equal(get(own, 'adopted'), undefined, `and does not call it adopted: ${JSON.stringify(own)}`);
    const replacing = parseTextContent(
      await third.request(
        'tools/call',
        {
          name: 'editor_run',
          arguments: {
            projectPath: project,
            op: 'start',
            headless: true,
            runtimeWaitMs: WINDOWED_BOOT_MS,
            graceful: false,
          },
        },
        WINDOWED_BOOT_MS + ENGINE_CALL_TIMEOUT_MS,
      ),
    );
    assert.equal(get(replacing, 'endedPreviousRun'), earlier, JSON.stringify(replacing));
    assert.equal(
      get(replacing, 'endedPreviousRunThrough'),
      'keeper',
      `the start says how it ended the run before it: ${JSON.stringify(replacing)}`,
    );
    const replacement = asNumber(get(replacing, 'runtime', 'pid'));
    await games.meet(replacement);
    await stop(third, replacement, `gdharness ended pid ${replacement} through the keeper holding it.`);

    const misled = await start(third, true);
    await replace(third);
    const liar = await listenForTheServer(() => 'gone', null);
    assert.ok(liar !== null, 'the lying keeper listens');
    try {
      writeFileSync(
        runRecordPath(project, runtime),
        JSON.stringify({ ...note(), keeper: liar.address }),
        'utf8',
      );
      const fourth = await serve({ GDHARNESS_STOP_WAIT_MS: '2000' });
      const answered = parseTextContent(
        await fourth.request(
          'tools/call',
          { name: 'editor_run', arguments: { op: 'stop', graceful: false } },
          ENGINE_CALL_TIMEOUT_MS,
        ),
      );
      assert.equal(
        get(answered, 'stopped'),
        false,
        `a game still running is not stopped: ${JSON.stringify(answered)}`,
      );
      assert.equal(get(answered, 'stillGoing'), misled, JSON.stringify(answered));
      assert.equal(await games.runs(misled), true, `pid ${misled} is still running`);
      process.kill(misled);
    } finally {
      liar.close();
    }

    if (process.platform === 'win32') {
      const fifth = await serve();
      const windowed = await start(fifth, false);
      await stop(fifth, windowed, `gdharness ended pid ${windowed} through the keeper holding it.`);
    }
  } finally {
    await games.end();
    for (const server of servers) {
      await server.stop().catch(() => undefined);
    }
    await sweepAKeeperCase(project, runtime);
  }
}

export async function testAStopAsksTheGameToCloseFirst(): Promise<void> {
  const godotPath = resolveGodotPath();
  if (!godotPath) {
    if (process.env['GDHARNESS_REQUIRE_GODOT']) {
      throw new Error('GDHARNESS_REQUIRE_GODOT is set and GODOT_PATH names no existing file.');
    }
    console.log('stop asks the game to close regression skipped (Godot not found)');
    return;
  }
  const project = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-close-first-'));
  const runtime = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-close-first-rt-'));
  const notes = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-close-first-notes-'));
  const server = new ServerProcess({
    env: {
      GODOT_PATH: godotPath,
      GDHARNESS_PROJECT: project,
      GDHARNESS_RUNTIME_DIR: runtime,
      GDHARNESS_CLOSE_WAIT_MS: '6000',
    },
  });
  const games = new MetProcesses();
  const call = async (args: Record<string, unknown>): Promise<unknown> => {
    const response = await server.request(
      'tools/call',
      { name: 'editor_run', arguments: args },
      WINDOWED_BOOT_MS + ENGINE_CALL_TIMEOUT_MS,
    );
    return parseTextContent(response) ?? textOf(response);
  };
  const start = async (name: string, extra: Record<string, unknown> = {}): Promise<unknown> => {
    mkdirSync(join(notes, name));
    const started = await call({
      projectPath: project,
      op: 'start',
      headless: true,
      runtimeWaitMs: WINDOWED_BOOT_MS,
      env: {
        CLOSE_NOTES: join(notes, name),
        ...(extra['env'] === undefined ? {} : asObject(extra['env'], 'the env asked for')),
      },
      ...Object.fromEntries(Object.entries(extra).filter(([key]) => key !== 'env')),
    });
    assert.equal(
      get(started, 'runtime', 'listening'),
      true,
      `the game should announce: ${JSON.stringify(started)}`,
    );
    await games.meet(asNumber(get(started, 'runtime', 'pid')));
    const ready = join(notes, name, 'ready');
    for (const deadline = Date.now() + ENGINE_CALL_TIMEOUT_MS; !existsSync(ready); ) {
      assert.ok(
        Date.now() < deadline,
        `the ${name} game should reach its _ready: ${JSON.stringify(started)}`,
      );
      await delay(50);
    }
    return started;
  };
  const noted = (name: string): string[] => readdirSync(join(notes, name)).toSorted();
  const until = async (name: string, what: string): Promise<void> => {
    for (const deadline = Date.now() + ENGINE_CALL_TIMEOUT_MS; !existsSync(join(notes, name, what)); ) {
      assert.ok(Date.now() < deadline, `the ${name} game should note ${what}`);
      await delay(50);
    }
  };
  try {
    writeFileSync(
      join(project, 'project.godot'),
      '; Engine configuration file.\nconfig_version=5\n\n[application]\nconfig/name="Close first"\n' +
        'run/main_scene="res://main.tscn"\n\n[autoload]\n\n' +
        'GdharnessRuntime="*res://addons/gdharness_runtime/runtime_autoload.gd"\n',
    );
    writeFileSync(
      join(project, 'main.gd'),
      [
        'extends Node',
        '',
        'var _busy: bool = OS.get_environment("BUSY") == "1"',
        '',
        '',
        'func _process(_delta: float) -> void:',
        '\tif _busy:',
        '\t\t_busy = false',
        '\t\t_note("busy")',
        '\t\tOS.delay_msec(4000)',
        '',
        '',
        'func _ready() -> void:',
        '\tif OS.get_environment("KEEP_OPEN") == "1":',
        '\t\tget_tree().auto_accept_quit = false',
        '\t_note("ready")',
        '',
        '',
        'func _notification(what: int) -> void:',
        '\tif what == NOTIFICATION_WM_CLOSE_REQUEST:',
        '\t\t_note("close_request")',
        '\telif what == NOTIFICATION_EXIT_TREE:',
        '\t\t_note("exit_tree")',
        '',
        '',
        'func _note(what: String) -> void:',
        '\tvar _made: Error = DirAccess.make_dir_absolute(OS.get_environment("CLOSE_NOTES").path_join(what))',
        '',
      ].join('\n'),
    );
    writeFileSync(
      join(project, 'main.tscn'),
      '[gd_scene load_steps=2 format=3]\n\n[ext_resource type="Script" path="res://main.gd" id="1"]\n\n' +
        '[node name="Main" type="Node"]\nscript = ExtResource("1")\n',
    );
    cpSync(
      join('src', 'godot', 'addons', 'gdharness_runtime'),
      join(project, 'addons', 'gdharness_runtime'),
      {
        recursive: true,
      },
    );
    await server.initialize('regression-test');

    const closing = await start('closes');
    const closed = await call({ op: 'stop' });
    const closedShown = JSON.stringify(closed);
    assert.equal(get(closed, 'stopped'), true, closedShown);
    assert.equal(get(closed, 'endedThrough'), 'close', `the close ended it: ${closedShown}`);
    assert.equal(get(closed, 'exitCode'), 0, `with its own exit code: ${closedShown}`);
    assert.equal(get(closed, 'exitSignal'), undefined, closedShown);
    assert.equal(get(closed, 'notClosedBecause'), undefined, closedShown);
    assert.match(
      text(get(closed, 'note')),
      /^The game was asked to close, as a player's close asks it, and exited/,
      closedShown,
    );
    assert.deepEqual(noted('closes'), ['close_request', 'exit_tree', 'ready'], 'its own close ran');
    assert.equal(isAlive(asNumber(get(closing, 'runtime', 'pid'))), false, 'and it has gone');

    const staying = await start('stays', { env: { KEEP_OPEN: '1' } });
    const kept = await call({ op: 'stop' });
    const keptShown = JSON.stringify(kept);
    assert.equal(get(kept, 'stopped'), true, keptShown);
    assert.match(text(get(kept, 'endedThrough')), /^(keeper|signal)$/, keptShown);
    assert.match(
      text(get(kept, 'notClosedBecause')),
      /^it was asked to close and was still running 6 seconds later\. Its tree does not quit on a close by itself \(auto_accept_quit is off\)/,
      keptShown,
    );
    assert.match(
      text(get(kept, 'note')),
      /It was asked to close first and was not ended by that: it was asked/,
      keptShown,
    );
    assert.match(text(get(kept, 'note')), /Ended that way, the game ran none of its own close\./, keptShown);
    assert.deepEqual(noted('stays'), ['close_request', 'ready'], 'the close reached it and it stayed');
    assert.equal(isAlive(asNumber(get(staying, 'runtime', 'pid'))), false, 'and it has gone');

    const busy = await start('busy', { env: { BUSY: '1' } });
    await until('busy', 'busy');
    const waited = await call({ op: 'stop' });
    const waitedShown = JSON.stringify(waited);
    assert.equal(get(waited, 'endedThrough'), 'close', `the close ended it: ${waitedShown}`);
    assert.equal(get(waited, 'notClosedBecause'), undefined, waitedShown);
    assert.deepEqual(noted('busy'), ['busy', 'close_request', 'exit_tree', 'ready'], 'its own close ran');
    assert.equal(isAlive(asNumber(get(busy, 'runtime', 'pid'))), false, 'and it has gone');

    await start('killed');
    const killed = await call({ op: 'stop', graceful: false });
    const killedShown = JSON.stringify(killed);
    assert.equal(get(killed, 'stopped'), true, killedShown);
    assert.match(text(get(killed, 'endedThrough')), /^(keeper|signal)$/, killedShown);
    assert.equal(get(killed, 'notClosedBecause'), undefined, killedShown);
    assert.match(
      text(get(killed, 'note')),
      /It was not asked to close first, since graceful was false, so it ran none of its own close/,
      killedShown,
    );
    assert.deepEqual(noted('killed'), ['ready'], 'no close reached it');

    const disowned = asNumber(get(await start('disowned'), 'runtime', 'pid'));
    const announcement = readdirSync(runtime, { recursive: true, encoding: 'utf8' })
      .map((name) => join(runtime, name))
      .find((file) => {
        try {
          return get(JSON.parse(readFileSync(file, 'utf8')) as unknown, 'pid') === disowned;
        } catch {
          return false;
        }
      });
    assert.ok(announcement !== undefined, `the game's announcement under ${runtime}`);
    const announced = asObject(JSON.parse(readFileSync(announcement, 'utf8')), "the game's announcement");
    const elsewhere = join(notes, 'elsewhere');
    writeFileSync(
      announcement,
      JSON.stringify({ ...announced, project: { name: 'Elsewhere', path: elsewhere } }),
    );
    const refused = await call({ op: 'stop' });
    const refusedShown = JSON.stringify(refused);
    assert.equal(get(refused, 'stopped'), true, refusedShown);
    assert.match(text(get(refused, 'endedThrough')), /^(keeper|signal)$/, refusedShown);
    assert.equal(
      get(refused, 'notClosedBecause'),
      `the runtime announced under pid ${disowned} is a game of ${elsewhere}, not of this run's project`,
      refusedShown,
    );
    assert.deepEqual(noted('disowned'), ['ready'], 'no close reached it');

    await start('replaced');
    const replacing = await start('replacing');
    assert.equal(
      get(replacing, 'endedPreviousRunThrough'),
      'close',
      `the start closed the run before it: ${JSON.stringify(replacing)}`,
    );
    assert.deepEqual(noted('replaced'), ['close_request', 'exit_tree', 'ready'], 'the replaced run closed');
    const last = await call({ op: 'stop' });
    assert.equal(get(last, 'endedThrough'), 'close', JSON.stringify(last));
  } finally {
    await games.end();
    await server.stop().catch(() => undefined);
    sweep(project);
    sweep(runtime);
    sweep(notes);
  }
}
