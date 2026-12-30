import assert from 'node:assert/strict';
import { existsSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { basename, join } from 'node:path';
import { alive } from '../../src/alive.js';
import { bootNotePath, MAIN_SCENE, readBootNote } from '../../src/boot-note.js';
import { descendantsIn, processTree, readCommandLine } from '../../src/process-children.js';
import { asArray, asNumber, get, text } from '../support/json.js';
import { parseTextContent, textOf } from '../support/json-rpc.js';
import { endWhatAnnouncedIn, MetProcesses } from '../support/met.js';
import { ENGINE_CALL_TIMEOUT_MS } from '../support/regression/played-games.js';
import { withAPlayingEditor } from '../support/regression/playing-editor.js';
import { resolveGodotPath } from '../support/regression/scene-projects.js';
import { cameTrue } from '../support/regression/stand-in-engines.js';
import { delay } from '../support/regression/waiting.js';
import type { ServerProcess } from '../support/server.js';

const BENCH_ANNOUNCE_MS = 90_000;

export async function testARealBenchTakesItsWorkerWithIt(): Promise<void> {
  const engine = resolveGodotPath();
  if (!engine) {
    if (process.env['GDHARNESS_REQUIRE_GODOT']) {
      throw new Error('GDHARNESS_REQUIRE_GODOT is set and GODOT_PATH names no existing file.');
    }
    console.log('real bench and worker regression skipped (Godot not found)');
    return;
  }
  for (const each of engineShapes(engine)) {
    for (const tiedAtStart of [true, false]) {
      await aRealBenchTakesItsWorkerWithIt(each, tiedAtStart);
    }
  }
}

function engineShapes(engine: string): string[] {
  const consoleSibling = engine.replace(/(_console)?\.exe$/i, '_console.exe');
  return process.platform === 'win32' && consoleSibling !== engine && existsSync(consoleSibling)
    ? [engine, consoleSibling]
    : [engine];
}

async function aRealBenchTakesItsWorkerWithIt(engine: string, tiedAtStart: boolean): Promise<void> {
  const shape = `${basename(engine)}, ${tiedAtStart ? 'tied at the start' : 'announced after the start'}`;
  await withAPlayingEditor(
    ({ adapter }) =>
      (tool) =>
        tool === 'playing_status'
          ? { ok: true, playing: false, scenePath: '', debugPort: adapter }
          : { ok: true },
    async ({ server, project, runtimeDir }) => {
      writeFileSync(
        join(project, 'bench.gd'),
        'extends Node\n\n\nfunc _ready() -> void:\n' +
          '\tvar worker := OS.create_process(\n' +
          '\t\tOS.get_executable_path(),\n' +
          '\t\t["--headless", "--path", ProjectSettings.globalize_path("res://"), "res://worker.tscn"]\n' +
          '\t)\n' +
          '\tprint("worker %d" % worker)\n\n\n' +
          'func _process(_delta: float) -> void:\n' +
          '\tvar until := Time.get_ticks_msec() + 12\n' +
          '\twhile Time.get_ticks_msec() < until:\n' +
          '\t\tpass\n',
      );
      writeFileSync(
        join(project, 'main.tscn'),
        '[gd_scene load_steps=2 format=3]\n\n[ext_resource type="Script" path="res://bench.gd" id="1"]\n\n' +
          '[node name="Bench" type="Node"]\nscript = ExtResource("1")\n',
      );
      writeFileSync(
        join(project, 'worker.gd'),
        'extends Node\n\n\nfunc _ready() -> void:\n' +
          '\tif "--leaf" in OS.get_cmdline_user_args():\n' +
          '\t\treturn\n' +
          '\tvar helper := OS.create_process(\n' +
          '\t\tOS.get_executable_path(),\n' +
          '\t\t["--headless", "--path", ProjectSettings.globalize_path("res://"), "res://worker.tscn", "--", "--leaf"]\n' +
          '\t)\n' +
          '\tvar noted := ProjectSettings.globalize_path("res://helper.pid")\n' +
          '\tvar note := FileAccess.open(noted + ".part", FileAccess.WRITE)\n' +
          '\tnote.store_string(str(helper))\n' +
          '\tnote.close()\n' +
          '\tvar _moved := DirAccess.rename_absolute(noted + ".part", noted)\n',
      );
      writeFileSync(
        join(project, 'worker.tscn'),
        '[gd_scene load_steps=2 format=3]\n\n[ext_resource type="Script" path="res://worker.gd" id="1"]\n\n' +
          '[node name="Worker" type="Node"]\nscript = ExtResource("1")\n',
      );
      const release = join(project, 'release.flag');
      if (!tiedAtStart) {
        writeFileSync(
          join(project, 'gate.gd'),
          'extends Node\n\n\nfunc _init() -> void:\n' +
            '\tvar flag := ProjectSettings.globalize_path("res://release.flag")\n' +
            '\twhile not FileAccess.file_exists(flag):\n' +
            '\t\tOS.delay_msec(10)\n',
        );
        const settings = join(project, 'project.godot');
        const runtimeLine = 'GdharnessRuntime=';
        const config = readFileSync(settings, 'utf8');
        assert.ok(config.includes(runtimeLine), `${shape}: the project registers the runtime`);
        writeFileSync(settings, config.replaceAll(runtimeLine, `Gate="*res://gate.gd"\n${runtimeLine}`));
      }

      const status = async (): Promise<unknown> =>
        parseTextContent(
          await server.request(
            'tools/call',
            { name: 'editor_status', arguments: {} },
            ENGINE_CALL_TIMEOUT_MS,
          ),
        );
      const startAskedAt = Date.now();
      const startResponse = await server.request(
        'tools/call',
        {
          name: 'editor_run',
          arguments: {
            projectPath: project,
            op: 'start',
            headless: true,
            runtimeWaitMs: tiedAtStart ? 20_000 : 1,
          },
        },
        ENGINE_CALL_TIMEOUT_MS,
      );
      const startAnsweredAt = Date.now();
      writeFileSync(release, '');
      const started = parseTextContent(startResponse) ?? { refused: textOf(startResponse) };
      let workerPid = 0;
      let helperPid = 0;
      try {
        const seen = readdirSync(runtimeDir)
          .filter((entry) => /^runtime-\d+\.json$/.test(entry))
          .map(
            (entry) => `${entry} +${Math.round(statSync(join(runtimeDir, entry)).mtimeMs - startAskedAt)}ms`,
          );
        assert.equal(
          get(started, 'runtime', 'listening'),
          tiedAtStart,
          `${shape}: ${JSON.stringify(started)} asked->answered ${startAnsweredAt - startAskedAt}ms, announcements ${seen.join(', ')}; server: ${server.stderr
            .split('\n')
            .filter((line) => line.includes('announce wait'))
            .join(' | ')}`,
        );
        const benchPid = asNumber(get(started, 'pid'), 'the spawned bench has a pid');
        const announcedFiles = (): string[] =>
          readdirSync(runtimeDir).filter((entry) => /^runtime-\d+\.json$/.test(entry));
        assert.ok(
          await cameTrue(() => announcedFiles().length === 3, BENCH_ANNOUNCE_MS),
          `${shape}: the bench, its worker and the helper should all announce: ${JSON.stringify(announcedFiles())}`,
        );
        const helperNote = join(project, 'helper.pid');
        assert.ok(
          await cameTrue(() => existsSync(helperNote), 5_000),
          `${shape}: the worker wrote the helper's pid`,
        );
        helperPid = Number(readFileSync(helperNote, 'utf8').trim());
        assert.ok(
          helperPid > 0,
          `${shape}: the helper's pid is a number: ${readFileSync(helperNote, 'utf8')}`,
        );
        const running = asArray(get(await status(), 'game', 'runtimes'));
        assert.equal(running.length, 3, `${shape}: ${JSON.stringify(running)}`);
        const printed = parseTextContent(
          await server.request(
            'tools/call',
            { name: 'editor_output', arguments: {} },
            ENGINE_CALL_TIMEOUT_MS,
          ),
        );
        const printedAt = Date.now();
        const workerLine = asArray(get(printed, 'entries'))
          .map((entry) => /^worker (\d+)$/.exec(text(get(entry, 'text')).trim()))
          .find((match) => match !== null);
        assert.ok(workerLine, `${shape}: the bench printed the worker's pid: ${JSON.stringify(printed)}`);
        workerPid = Number(workerLine[1]);
        assert.ok(
          running.some((one) => asNumber(get(one, 'pid')) === workerPid),
          `${shape}: the worker the bench printed is one of the announced games: ${JSON.stringify(running)}`,
        );
        assert.ok(
          running.some((one) => asNumber(get(one, 'pid')) === helperPid),
          `${shape}: and so is the helper the worker opened: ${JSON.stringify(running)}`,
        );
        const benchGame = running
          .map((one) => asNumber(get(one, 'pid')))
          .find((pid) => pid !== workerPid && pid !== helperPid);
        assert.ok(benchGame !== undefined, `${shape}: the remaining announced game is the bench`);

        const inspected = parseTextContent(
          await server.request(
            'tools/call',
            { name: 'runtime_inspect', arguments: { op: 'tree', nodePath: '/root' } },
            ENGINE_CALL_TIMEOUT_MS,
          ),
        );
        assert.equal(
          get(inspected, 'answeredBy'),
          benchGame,
          `${shape}: a call naming no pid reaches the bench: ${JSON.stringify(inspected)}`,
        );
        assert.match(JSON.stringify(inspected), /"Bench"/, `${shape}: and it is the bench's tree`);
        assert.ok(
          existsSync(bootNotePath(project)),
          `${shape}: the boot is noted once the run is tied; the server said:\n${server.stderr
            .split('\n')
            .filter((line) => line.includes('boot of pid'))
            .join('\n')}`,
        );
        const bootMs = asNumber(
          readBootNote(project, MAIN_SCENE),
          `${shape}: the boot is noted for the main scene`,
        );
        const announcedAt = statSync(join(runtimeDir, `runtime-${benchGame}.json`)).mtimeMs;
        assert.ok(
          bootMs >= announcedAt - startAnsweredAt - 50 && bootMs <= announcedAt - startAskedAt + 50,
          `${shape}: the note is the announcement's time against the start: ${bootMs}ms, for a bench announcing ${Math.round(announcedAt - startAnsweredAt)}ms to ${Math.round(announcedAt - startAskedAt)}ms after it`,
        );
        assert.doesNotMatch(JSON.stringify(inspected), /"Worker"/, `${shape}: not the worker's`);

        await delay(Math.max(0, 2_000 - asNumber(get(printed, 'elapsedMs')) - (Date.now() - printedAt)));
        const measured = parseTextContent(
          await server.request(
            'tools/call',
            { name: 'editor_output', arguments: { cpu: true } },
            ENGINE_CALL_TIMEOUT_MS,
          ),
        );
        const cpuSeconds = get(measured, 'cpuSeconds');
        if (cpuSeconds === undefined) {
          assert.match(
            text(get(measured, 'note')),
            /cpu was asked for and this platform would not say/,
            `${shape}: no number and no note: ${JSON.stringify(measured)}`,
          );
        } else {
          assert.ok(
            asNumber(cpuSeconds) >= 0.5,
            `${shape}: the bench has been working since it started, and the reading says so: ${JSON.stringify(measured)}`,
          );
        }

        const stopped = parseTextContent(
          await server.request(
            'tools/call',
            { name: 'editor_run', arguments: { op: 'stop', andChildren: true } },
            ENGINE_CALL_TIMEOUT_MS,
          ),
        );
        assert.equal(get(stopped, 'endedPid'), benchPid, `${shape}: ${JSON.stringify(stopped)}`);
        assert.deepEqual(
          get(stopped, 'endedChildren'),
          [workerPid, helperPid].toSorted((a, b) => a - b),
          `${shape}: the worker the bench opened and the helper the worker opened are ended with it: ${JSON.stringify(stopped)}`,
        );
        assert.equal(get(stopped, 'childrenLeft'), undefined, `${shape}: ${JSON.stringify(stopped)}`);
        assert.ok(
          await cameTrue(() => !alive(workerPid) && !alive(helperPid), 10_000),
          `${shape}: and both processes are gone`,
        );
        const deadline = Date.now() + 10_000;
        let afterwards = asArray(get(await status(), 'game', 'runtimes'));
        while (afterwards.length > 0 && Date.now() < deadline) {
          await delay(250);
          afterwards = asArray(get(await status(), 'game', 'runtimes'));
        }
        assert.deepEqual(
          afterwards,
          [],
          `${shape}: nothing of the project is announced afterwards: ${JSON.stringify(afterwards)}`,
        );
      } finally {
        await server.request(
          'tools/call',
          { name: 'editor_run', arguments: { op: 'stop' } },
          ENGINE_CALL_TIMEOUT_MS,
        );
        await endWhatAnnouncedIn(runtimeDir);
      }
    },
    { realAddon: true, engine, playsWindowed: true },
  );
}

export async function testAStopEndsTheProjectsUnannouncedWorkers(): Promise<void> {
  const engine = resolveGodotPath();
  if (!engine) {
    if (process.env['GDHARNESS_REQUIRE_GODOT']) {
      throw new Error('GDHARNESS_REQUIRE_GODOT is set and GODOT_PATH names no existing file.');
    }
    console.log('unannounced workers regression skipped (Godot not found)');
    return;
  }
  for (const each of engineShapes(engine)) {
    await aStopEndsTheProjectsUnannouncedWorkers(each);
  }
}

export async function testAnIdleStopEndsTheProjectsWorkersToo(): Promise<void> {
  const engine = resolveGodotPath();
  if (!engine) {
    if (process.env['GDHARNESS_REQUIRE_GODOT']) {
      throw new Error('GDHARNESS_REQUIRE_GODOT is set and GODOT_PATH names no existing file.');
    }
    console.log('idle stop with workers regression skipped (Godot not found)');
    return;
  }
  await withABenchAndItsUnannouncedWorkers(engine, IDLE_MINUTES, assertTheIdleStopEndsTheWorkers);
}

const IDLE_MINUTES = 0.25;

async function assertTheIdleStopEndsTheWorkers(run: UnannouncedWorkersRun): Promise<void> {
  const { server, met, benchPid, workers, other } = run;
  assert.ok(await cameTrue(() => !alive(benchPid), 60_000), 'the bench nobody called is stopped');
  assert.ok(
    (await Promise.all(workers.map((pid) => met.gone(pid, 10_000)))).every(Boolean),
    'and the workers it opened are ended with it',
  );
  assert.ok(alive(other), 'while the child that is not a game of the project is still there');
  const read = parseTextContent(
    await server.request('tools/call', { name: 'editor_output', arguments: {} }, ENGINE_CALL_TIMEOUT_MS),
  );
  assert.match(text(get(read, 'note')), /This game was stopped after 0\.25 minutes/, JSON.stringify(read));
  const said = asArray(get(read, 'entries')).map((entry) => text(get(entry, 'text')));
  assert.ok(
    said.includes(
      `gdharness ended the games of this project that this one had started: pids ${workers.join(', ')}.`,
    ),
    JSON.stringify(read),
  );
  assert.ok(
    said.some(
      (line) =>
        line.startsWith('gdharness left what this game had started and is not a game of this project: pid') &&
        line.includes(String(other)),
    ),
    JSON.stringify(read),
  );
}

async function aStopEndsTheProjectsUnannouncedWorkers(engine: string): Promise<void> {
  await withABenchAndItsUnannouncedWorkers(
    engine,
    null,
    assertAStopWithChildrenEndsTheWorkersAndNamesTheBystander,
  );
}

async function withABenchAndItsUnannouncedWorkers(
  engine: string,
  idleStopMinutes: number | null,
  ended: (run: UnannouncedWorkersRun) => Promise<void>,
): Promise<void> {
  const shape = basename(engine);
  await withAPlayingEditor(
    ({ adapter }) =>
      (tool) =>
        tool === 'playing_status'
          ? { ok: true, playing: false, scenePath: '', debugPort: adapter }
          : { ok: true },
    async ({ server, project }) => {
      rmSync(join(project, 'addons'), { recursive: true, force: true });
      if (idleStopMinutes !== null) {
        const settings = join(project, 'project.godot');
        writeFileSync(
          settings,
          `${readFileSync(settings, 'utf8')}\n[gdharness]\n\ngame/idle_stop_minutes=${String(idleStopMinutes)}\n`,
        );
      }
      const bystander = process.execPath.replaceAll('\\', '/');
      writeFileSync(join(project, 'bystander.js'), 'setInterval(() => {}, 1000);\n');
      writeFileSync(
        join(project, 'bench.gd'),
        'extends Node\n\n\nfunc _ready() -> void:\n' +
          '\tfor i: int in 2:\n' +
          '\t\tvar worker := OS.create_process(\n' +
          '\t\t\tOS.get_executable_path(),\n' +
          '\t\t\t["--headless", "--path", ProjectSettings.globalize_path("res://"), "res://worker.tscn"]\n' +
          '\t\t)\n' +
          '\t\tprint("worker %d" % worker)\n' +
          `\tvar other := OS.create_process("${bystander}", [ProjectSettings.globalize_path("res://bystander.js"), "--path", ProjectSettings.globalize_path("res://")])\n` +
          '\tprint("other %d" % other)\n',
      );
      writeFileSync(
        join(project, 'main.tscn'),
        '[gd_scene load_steps=2 format=3]\n\n[ext_resource type="Script" path="res://bench.gd" id="1"]\n\n' +
          '[node name="Bench" type="Node"]\nscript = ExtResource("1")\n',
      );
      writeFileSync(
        join(project, 'worker.tscn'),
        '[gd_scene format=3]\n\n[node name="Worker" type="Node"]\n',
      );

      const startResponse = await server.request(
        'tools/call',
        { name: 'editor_run', arguments: { projectPath: project, op: 'start', headless: true } },
        ENGINE_CALL_TIMEOUT_MS,
      );
      const started = parseTextContent(startResponse) ?? { refused: textOf(startResponse) };
      const run: UnannouncedWorkersRun = {
        shape,
        engine,
        server,
        started,
        met: new MetProcesses(),
        benchPid: 0,
        workers: [],
        other: 0,
      };
      try {
        await readTheWorkersAndTheBystanderTheBenchOpened(run);
        await ended(run);
      } finally {
        const benchPid = get(started, 'pid');
        const tree = typeof benchPid === 'number' ? await processTree() : undefined;
        const under = tree === undefined || typeof benchPid !== 'number' ? [] : descendantsIn(tree, benchPid);
        await run.met.meet(...under);
        await run.met.end();
        await server.request(
          'tools/call',
          { name: 'editor_run', arguments: { op: 'stop' } },
          ENGINE_CALL_TIMEOUT_MS,
        );
      }
    },
    { engine, playsWindowed: true },
  );
}

interface UnannouncedWorkersRun {
  readonly shape: string;
  readonly engine: string;
  readonly server: ServerProcess;
  readonly started: unknown;
  readonly met: MetProcesses;
  benchPid: number;
  workers: number[];
  other: number;
}

async function readTheWorkersAndTheBystanderTheBenchOpened(run: UnannouncedWorkersRun): Promise<void> {
  const { shape, server, started, met } = run;
  assert.equal(get(started, 'runtime', 'listening'), true, `${shape}: ${JSON.stringify(started)}`);
  run.benchPid = asNumber(get(started, 'pid'), 'the spawned bench has a pid');
  const lines = await waitForTheBenchToPrintWhatItOpened(server);
  assert.ok(
    lines.some((line) => /^other \d+$/.test(line)),
    `${shape}: the bench prints what it opened: ${JSON.stringify(lines)}`,
  );
  const { workers, other } = workersAndBystanderPrintedBy(lines);
  run.workers = workers;
  run.other = other;
  assert.equal(workers.length, 2, `${shape}: two workers: ${JSON.stringify(lines)}`);
  assert.ok(other > 0 && workers.every((pid) => pid > 0), `${shape}: every pid is a number`);
  await met.meet(...workers, other);
  assert.ok(
    await cameTrue(() => workers.every(alive) && alive(other), 5_000),
    `${shape}: all three are up before the stop`,
  );
  const status = parseTextContent(
    await server.request('tools/call', { name: 'editor_status', arguments: {} }, ENGINE_CALL_TIMEOUT_MS),
  );
  assert.deepEqual(
    asArray(get(status, 'game', 'runtimes')).map((runtime) => get(runtime, 'pid')),
    [run.benchPid],
    `${shape}: only the bench has a runtime, and no worker announces: ${JSON.stringify(status)}`,
  );
}

async function waitForTheBenchToPrintWhatItOpened(server: ServerProcess): Promise<string[]> {
  const printed = async (): Promise<string[]> =>
    asArray(
      get(
        parseTextContent(
          await server.request(
            'tools/call',
            { name: 'editor_output', arguments: {} },
            ENGINE_CALL_TIMEOUT_MS,
          ),
        ),
        'entries',
      ),
    ).map((entry) => text(get(entry, 'text')).trim());
  const deadline = Date.now() + 30_000;
  let lines = await printed();
  while (!lines.some((line) => /^other \d+$/.test(line)) && Date.now() < deadline) {
    await delay(250);
    lines = await printed();
  }
  return lines;
}

function workersAndBystanderPrintedBy(lines: readonly string[]): { workers: number[]; other: number } {
  const workers: number[] = [];
  let other = 0;
  for (const line of lines) {
    const worker = /^worker (\d+)$/.exec(line);
    if (worker) workers.push(Number(worker[1]));
    const bystanding = /^other (\d+)$/.exec(line);
    if (bystanding) other = Number(bystanding[1]);
  }
  return { workers: workers.toSorted((a, b) => a - b), other };
}

async function assertAStopWithChildrenEndsTheWorkersAndNamesTheBystander(
  run: UnannouncedWorkersRun,
): Promise<void> {
  const { shape, engine, server, met, benchPid, workers, other } = run;
  const table = await processTree();
  assert.ok(table !== undefined, `${shape}: the platform lists its processes`);
  const executableOf = (pid: number): string => readCommandLine(table.get(pid)?.command ?? '').executable;

  const stopped = parseTextContent(
    await server.request(
      'tools/call',
      { name: 'editor_run', arguments: { op: 'stop', andChildren: true } },
      ENGINE_CALL_TIMEOUT_MS,
    ),
  );
  assert.equal(get(stopped, 'endedPid'), benchPid, `${shape}: ${JSON.stringify(stopped)}`);
  const listed = [benchPid, ...descendantsIn(table, benchPid)].map((pid) => ({ pid, ...table.get(pid) }));
  assert.deepEqual(
    get(stopped, 'endedChildren'),
    workers,
    `${shape}: both workers are ended, announced or not: ${JSON.stringify({ stopped, listed })}`,
  );
  for (const worker of workers) {
    assert.match(
      text(get(stopped, 'identifiedBy', String(worker))),
      /run with --path .*, this project's engine on this project/,
      `${shape}: and what identified ${worker} is said: ${JSON.stringify(stopped)}`,
    );
  }
  const left = asArray(get(stopped, 'childrenLeft')).map((pid) => asNumber(pid));
  assert.ok(
    left.includes(other),
    `${shape}: the process that is not an engine is left and named: ${JSON.stringify(stopped)}`,
  );
  assert.ok(
    workers.every((pid) => !left.includes(pid)),
    `${shape}: and no worker is: ${JSON.stringify(stopped)}`,
  );
  const enginesLeft = left.filter((pid) => /godot/i.test(executableOf(pid)));
  assert.deepEqual(
    enginesLeft,
    [],
    `${shape}: no engine is left unaccounted for: ${JSON.stringify(left.map((pid) => [pid, executableOf(pid)]))}`,
  );
  assert.match(
    text(get(stopped, 'note')),
    /2 processes the game had started for itself were ended with it.*2 this project's engine run with --path on it, by their command line/,
  );
  assert.match(text(get(stopped, 'note')), /it had started (was|were) left, named under childrenLeft/);
  assert.ok(
    (await Promise.all(workers.map((pid) => met.gone(pid, 10_000)))).every(Boolean),
    `${shape}: and both worker processes are gone`,
  );
  if (!/_console\.exe$/i.test(engine)) {
    assert.ok(alive(other), `${shape}: while the other child is still there`);
  }
}
