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

/**
 * How long three engines of one bench are given to announce between them.
 * Sized to three cold boots on a loaded machine: what binds an engine start is the commit charge, not free memory.
 */
const BENCH_ANNOUNCE_MS = 90_000;

/**
 * A stop with andChildren ends a worker a real game opened with OS.create_process, which opens a helper of its own, all announcing through the runtime addon.
 * Under every engine shape: with the Windows console wrapper the handle is not the game and the worker is its grandchild.
 * Twice each: the bench announcing inside the start's wait, and with the wait too short, where only the process tree can decide.
 */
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

/**
 * [param engine] and, on Windows, the console build beside it when there is one, which the installer's archive carries.
 */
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
      // The bench works, every frame, so that its processor time is a number that separates it
      // from a wrapper standing in front of it.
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
      // The worker opens a helper of its own, so the stop has a process two levels down to find. Its pid goes into a file,
      // since what a process opened with OS.create_process prints reaches no transcript.
      writeFileSync(
        join(project, 'worker.gd'),
        'extends Node\n\n\nfunc _ready() -> void:\n' +
          '\tif "--leaf" in OS.get_cmdline_user_args():\n' +
          '\t\treturn\n' +
          '\tvar helper := OS.create_process(\n' +
          '\t\tOS.get_executable_path(),\n' +
          '\t\t["--headless", "--path", ProjectSettings.globalize_path("res://"), "res://worker.tscn", "--", "--leaf"]\n' +
          '\t)\n' +
          // Renamed into place, since the wait below is for the file and it exists before its pid.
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
      // The second shape needs the runtime to announce after the start has answered: an autoload ahead of the runtime holds
      // the engine's boot until the file the test writes once the call has answered.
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
        // The worker announces a moment after the bench, and the helper after that. Waited for on disk, since a status call
        // between the announcements would tie the run to the one game announced.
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
        // Which of the two is the worker is what the bench printed, not the one that is not the
        // handle: under the Windows console build the handle is a wrapper and neither is it.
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

        // A call naming no game reaches the bench, not its worker, and says so: with three games
        // of the project announced and the run tied to none yet, this is the tree's answer.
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
        // The boot is noted for the next start however the run was tied, or headless starts tied after their wait
        // would wait the usual budget on every start.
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
        // The run starts between the start being asked and answered, and the second shape is tied
        // seconds after the bench announced, so a note taken at the tie lands past this window.
        const announcedAt = statSync(join(runtimeDir, `runtime-${benchGame}.json`)).mtimeMs;
        assert.ok(
          bootMs >= announcedAt - startAnsweredAt - 50 && bootMs <= announcedAt - startAskedAt + 50,
          `${shape}: the note is the announcement's time against the start: ${bootMs}ms, for a bench announcing ${Math.round(announcedAt - startAnsweredAt)}ms to ${Math.round(announcedAt - startAskedAt)}ms after it`,
        );
        assert.doesNotMatch(JSON.stringify(inspected), /"Worker"/, `${shape}: not the worker's`);

        // Processor time is the bench's, working every frame, not a wrapper's, which does nothing. The number when the platform
        // gives one, or its note, since a loaded Windows runner holds the ask past its budget.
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
        // Given a moment: the stop answers without waiting for the exit, and a signalled process reads as alive until the OS is done.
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
        // Everything that announced in this fixture's own directory is this fixture's, so workers of failed runs are still ended.
        await endWhatAnnouncedIn(runtimeDir);
      }
    },
    { realAddon: true, engine, playsWindowed: true },
  );
}

/**
 * A stop with andChildren ends the workers of a bench that announce nothing, as in a project that keeps the runtime out of its benches.
 * Each is the project's own engine run with `--path` on the project. The stop ends two, names what identified each, and leaves a non-engine process named.
 * Under every engine shape, since under the console wrapper the workers' executable is the engine's, not the handle's.
 */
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

async function aStopEndsTheProjectsUnannouncedWorkers(engine: string): Promise<void> {
  const shape = basename(engine);
  await withAPlayingEditor(
    ({ adapter }) =>
      (tool) =>
        tool === 'playing_status'
          ? { ok: true, playing: false, scenePath: '', debugPort: adapter }
          : { ok: true },
    async ({ server, project }) => {
      // No runtime addon anywhere in the project, so nothing here can announce and the start
      // does not wait for it.
      rmSync(join(project, 'addons'), { recursive: true, force: true });
      // A third child that is not an engine: this process's own executable running a script that sleeps, given `--path` as an
      // argument of its own. A script file rather than `-e`, since `-e` is also how an editor is asked for.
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
        await assertAStopWithChildrenEndsTheWorkersAndNamesTheBystander(run);
      } finally {
        // Listed before the stop, since POSIX hands a bench's orphans to init the moment it goes. Everything under the bench
        // is this fixture's, so no engine is left behind.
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

/** Waits for the bench to print the pids of its two workers and the bystander, which are met and found alive. */
async function readTheWorkersAndTheBystanderTheBenchOpened(run: UnannouncedWorkersRun): Promise<void> {
  const { shape, server, started, met } = run;
  assert.equal(get(started, 'runtime', 'mayYetAnnounce'), false, `${shape}: ${JSON.stringify(started)}`);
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
}

/** The bench's printed lines, read until it has said what it opened or thirty seconds have gone. */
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

/** A stop with andChildren ends both workers, names the bystander that is not an engine, and leaves no engine behind. */
async function assertAStopWithChildrenEndsTheWorkersAndNamesTheBystander(
  run: UnannouncedWorkersRun,
): Promise<void> {
  const { shape, engine, server, met, benchPid, workers, other } = run;
  // Read while everything lives, to say afterwards what each process named was.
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
  assert.deepEqual(
    get(stopped, 'endedChildren'),
    workers,
    `${shape}: both workers are ended, announced or not: ${JSON.stringify(stopped)}`,
  );
  for (const worker of workers) {
    assert.match(
      text(get(stopped, 'identifiedBy', String(worker))),
      /run with --path .*, this project's engine on this project/,
      `${shape}: and what identified ${worker} is said: ${JSON.stringify(stopped)}`,
    );
  }
  // Named among what is left, rather than the whole of it: on Windows a console process
  // opened from a game brings a conhost of its own, which is a child of the run too.
  const left = asArray(get(stopped, 'childrenLeft')).map((pid) => asNumber(pid));
  assert.ok(
    left.includes(other),
    `${shape}: the process that is not an engine is left and named: ${JSON.stringify(stopped)}`,
  );
  assert.ok(
    workers.every((pid) => !left.includes(pid)),
    `${shape}: and no worker is: ${JSON.stringify(stopped)}`,
  );
  // Nor the run's own engine: under the console wrapper it sits under the handle, and it is
  // not something the game started. Read off the table taken before the stop, since by now
  // it is gone.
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
  // Under the console wrapper everything under it goes when it does, the bystander with the
  // rest, so whether it is still there is the platform's doing and not this stop's: what
  // the stop owes is that it was named and not signalled, which is held above.
  if (!/_console\.exe$/i.test(engine)) {
    assert.ok(alive(other), `${shape}: while the other child is still there`);
  }
}
