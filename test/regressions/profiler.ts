import assert from 'node:assert/strict';
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { createServer, type Socket } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { DebuggerStream, framedCommand } from '../../src/godot-variant.js';
import { profilePath, runRecordPath, writeRunRecord } from '../../src/run-record.js';
import type { ProfileTotals } from '../../src/script-profile.js';
import {
  frameFunctionsFor,
  PROFILE_FROM_START,
  ProfileAggregate,
  profiledFunctions,
  profileFileWriter,
  profilerOn,
  queuedMessagesOf,
  readProfileFile,
  totalsSince,
  UNNAMED_PREFIX,
  writeProfileFile,
} from '../../src/script-profile.js';
import type { ChildProcess } from '../../src/spawn.js';
import { spawnHidden } from '../../src/spawn.js';
import { asArray, asNumber, asObject, get, text } from '../support/json.js';
import type { JsonRpcMessage } from '../support/json-rpc.js';
import { textOf } from '../support/json-rpc.js';
import { ENGINE_CALL_TIMEOUT_MS } from '../support/regression/played-games.js';
import { resolveGodotPath } from '../support/regression/scene-projects.js';
import { answeredWithin, delay } from '../support/regression/waiting.js';
import { listenOnAReservedPort, ServerProcess } from '../support/server.js';
import { sweep } from '../support/sweep.js';

/**
 * A game started to be profiled from its start holds its start until the profiler is on.
 *
 * The debugger switches the profiler on with a message the game reads only on a poll, every 2048
 * lines of script, so the main scene's _ready could run before it: a game played on a macOS runner
 * counted 25 calls of a function called 26 times, the first from _ready. Here the debugger is a
 * stand-in that sends the switch a second and a half after the game connects, which no _ready
 * waits for. Three runs:
 * - told it is to be profiled from its start, the game counts the one call its _ready makes
 * - not told, the same run misses it, which shows the switch arrived after _ready
 * - told, with a debugger that never sends the switch, it carries on after its wait and says so.
 */
export async function testAProfileFromTheStartWaitsForTheProfiler(): Promise<void> {
  const engine = resolveGodotPath();
  if (!engine) {
    if (process.env['GDHARNESS_REQUIRE_GODOT']) {
      throw new Error('GDHARNESS_REQUIRE_GODOT is set and GODOT_PATH names no existing file.');
    }
    console.log('profile from the start regression skipped (Godot not found)');
    return;
  }
  const project = mkdtempSync(join(tmpdir(), 'gdharness-profile-start-'));
  // Its own, so the games announce nowhere a server on this machine looks.
  const runtimeDir = mkdtempSync(join(tmpdir(), 'gdharness-profile-start-rt-'));
  try {
    cpSync(
      join('src', 'godot', 'addons', 'gdharness_runtime'),
      join(project, 'addons', 'gdharness_runtime'),
      {
        recursive: true,
      },
    );
    writeFileSync(
      join(project, 'project.godot'),
      '; Engine configuration file.\nconfig_version=5\n\n[application]\nconfig/name="FromTheStart"\n' +
        'run/main_scene="res://main.tscn"\n\n[autoload]\n\n' +
        'GdharnessRuntime="*res://addons/gdharness_runtime/runtime_autoload.gd"\n',
    );
    writeFileSync(
      join(project, 'main.gd'),
      'extends Node\n\nvar seen: int = 0\n\n\nfunc marker(times: int) -> int:\n\tfor index: int in times:\n' +
        '\t\tseen += index\n\treturn seen\n\n\nfunc _ready() -> void:\n\tprint(marker(3))\n' +
        '\tawait get_tree().process_frame\n\tget_tree().quit()\n',
    );
    writeFileSync(
      join(project, 'main.tscn'),
      '[gd_scene load_steps=2 format=3]\n\n[ext_resource type="Script" path="res://main.gd" id="1"]\n\n' +
        '[node name="Main" type="Node"]\nscript = ExtResource("1")\n',
    );
    // A first frame naming as many functions as the profiler takes, one message each, which is more
    // than a socket's buffers hold: a debugger reading none of it leaves most in the game's queue.
    const named = 2000;
    writeFileSync(
      join(project, 'loud.gd'),
      [
        'extends Node',
        '',
        ...Array.from({ length: named }, (_, i) => `func f${i}() -> int:\n\treturn ${i}\n`),
        'func _ready() -> void:',
        '\tvar sum := 0',
        ...Array.from({ length: named }, (_, i) => `\tsum += f${i}()`),
        '\tprint(sum)',
        '\tawait get_tree().process_frame',
        '\tget_tree().quit()',
        '',
      ].join('\n'),
    );
    writeFileSync(
      join(project, 'loud.tscn'),
      '[gd_scene load_steps=2 format=3]\n\n[ext_resource type="Script" path="res://loud.gd" id="1"]\n\n' +
        '[node name="Loud" type="Node"]\nscript = ExtResource("1")\n',
    );
    // One run under a stand-in debugger that sends the switch [param switchAfterMs] after the game
    // connects, or never when null, and reads nothing for [param behindMs] after it connects: the
    // calls of marker it counted, whether the totals came, whether the game had gone before the
    // debugger read again, and what the game printed.
    const run = async (
      fromTheStart: boolean,
      switchAfterMs: number | null,
      behindMs = 0,
      scene = 'res://main.tscn',
    ): Promise<{ calls: number; complete: boolean; asked: string[]; goneUnread: boolean; said: string }> => {
      const debuggerServer = createServer();
      // The game's asks for an answer and its totals, in the order they arrived.
      const asked: string[] = [];
      const port = await listenOnAReservedPort(debuggerServer);
      // The cap the server asks for, from the engine's default debugger queue. A smaller one caps the
      // totals the engine sends, in its own order, and the runtime addon's functions alone can fill it.
      const cap = frameFunctionsFor(queuedMessagesOf(null));
      const aggregate = new ProfileAggregate(Date.now(), cap);
      // Read once the game has gone and its debugger connection has closed: the last messages, the
      // totals among them, can still be arriving after the process has exited.
      const watch = { connectionClosed: Promise.resolve(), readingAgain: false };
      debuggerServer.on('connection', (socket) => {
        serveAStandInDebugger(socket, { cap, switchAfterMs, behindMs, asked, aggregate, watch });
      });
      const said = await playUnderADebugger({ engine, project, runtimeDir, port, fromTheStart, scene });
      const goneUnread = behindMs > 0 && !watch.readingAgain;
      await watch.connectionClosed;
      debuggerServer.close();
      const totals = aggregate.snapshot();
      const row = profiledFunctions(totals, 100).functions.find((one) => one.function === 'marker');
      // What the debugger was sent, beside what the game printed, so a miss says whether the totals
      // arrived at all or arrived without the call.
      const sent = Object.entries(totals.functions).filter(
        ([signature]) => signature.includes('main.gd') || signature.startsWith(UNNAMED_PREFIX),
      );
      return {
        calls: row?.calls ?? 0,
        complete: totals.complete,
        asked,
        goneUnread,
        said: `${said}\ntotals complete: ${totals.complete}, capped: ${totals.totalCapped}, functions: ${Object.keys(totals.functions).length}, frames: ${totals.frames}, dropped by the game's queue: ${totals.dropped ?? 0}, gone before the debugger read again: ${goneUnread}, main.gd: ${JSON.stringify(sent)}`,
      };
    };

    const told = await run(true, 1500);
    assert.equal(
      told.calls,
      1,
      `told to profile from the start, the call _ready made is counted:\n${told.said}`,
    );
    const untold = await run(false, 1500);
    assert.equal(
      untold.calls,
      0,
      `not told, the same run misses it, so the switch did arrive after _ready:\n${untold.said}`,
    );
    const never = await run(true, null);
    assert.match(
      never.said,
      /was started to be profiled from its start, and the profiler was not on 5000 ms later/,
      `with no switch coming, the game carries on after its wait and says so:\n${never.said}`,
    );

    // A debugger six seconds behind, past the three a quitting game gives one that may never answer.
    // Started for a profile by gdharness, the game's debugger is one that answers, so the game waits
    // for it and its totals arrive. A fixed three seconds lost them on a loaded macOS runner.
    const behind = await run(true, 0, 6000, 'res://loud.tscn');
    assert.deepEqual(
      [behind.complete, behind.goneUnread],
      [true, false],
      `a debugger that fell behind is waited for and still gets the totals:\n${behind.said}`,
    );
    assert.doesNotMatch(behind.said, /did not confirm/, behind.said);
    // And the game waited for that debugger to read everything before it switched the profiler off,
    // so the totals and the names they bring went into an empty queue: without it the queue still held
    // the first frame's names, and the engine dropped the totals in one run of four here.
    assert.deepEqual(
      behind.asked,
      ['gdharness:profile_sent', 'servers:profile_total', 'gdharness:profile_sent'],
      behind.said,
    );
    // Not told, the debugger could be any, which may never answer: the game gives up after the short
    // wait, says so, and has gone before the debugger reads again. Whether its totals survive it is
    // the platform's: Linux's socket buffer holds what the game wrote last, and they arrive anyway.
    const unknown = await run(false, 0, 9000, 'res://loud.tscn');
    assert.deepEqual(
      [
        unknown.said.includes(
          "[gdharness] the debugger did not confirm the profiler's totals within 3000 ms",
        ),
        unknown.goneUnread,
      ],
      [true, true],
      `a debugger not known to answer holds the exit for the short wait only:\n${unknown.said}`,
    );
  } finally {
    sweep(project);
    sweep(runtimeDir);
  }
}

/**
 * Answers one game connection as a stand-in debugger: it sends the profiler switch after
 * [param options.switchAfterMs] unless null, reads nothing for [param options.behindMs], continues
 * at a break, confirms the totals and feeds what arrives to the aggregate.
 */
function serveAStandInDebugger(
  socket: Socket,
  options: {
    cap: number;
    switchAfterMs: number | null;
    behindMs: number;
    asked: string[];
    aggregate: ProfileAggregate;
    watch: { connectionClosed: Promise<void>; readingAgain: boolean };
  },
): void {
  const { cap, switchAfterMs, behindMs, asked, aggregate, watch } = options;
  const stream = new DebuggerStream();
  if (switchAfterMs !== null) {
    setTimeout(() => socket.write(profilerOn(cap)), switchAfterMs);
  }
  // A debugger fallen behind, as a keeper on a loaded runner is: what the game sends waits in
  // its own queue meanwhile, the totals and the word that they were sent among it.
  if (behindMs > 0) {
    socket.pause();
    setTimeout(() => {
      watch.readingAgain = true;
      socket.resume();
    }, behindMs);
  }
  socket.on('data', (chunk: Buffer) => {
    for (const received of stream.push(chunk)) {
      if ('message' in received && received.message === 'debug_enter') {
        socket.write(framedCommand('continue', []));
      }
      if ('message' in received && received.message === 'gdharness:profile_sent') {
        socket.write(framedCommand('gdharness:profile_received', []));
      }
      if (
        'message' in received &&
        (received.message === 'gdharness:profile_sent' || received.message === 'servers:profile_total')
      ) {
        asked.push(received.message);
      }
      aggregate.take(received, Date.now());
    }
  });
  socket.on('error', () => undefined);
  watch.connectionClosed = new Promise<void>((closed) => {
    socket.on('close', () => {
      closed();
    });
  });
}

/** Plays [param options.scene] headless against the debugger on [param options.port] and answers what it printed. */
async function playUnderADebugger(options: {
  engine: string;
  project: string;
  runtimeDir: string;
  port: number;
  fromTheStart: boolean;
  scene: string;
}): Promise<string> {
  const { engine, project, runtimeDir, port, fromTheStart, scene } = options;
  const { [PROFILE_FROM_START]: _unset, ...inherited } = process.env;
  const game = spawnHidden(
    engine,
    [
      '--headless',
      '--path',
      project,
      '--remote-debug',
      `tcp://127.0.0.1:${port}`,
      '--skip-breakpoints',
      '--ignore-error-breaks',
      scene,
    ],
    {
      env: fromTheStart
        ? { ...inherited, GDHARNESS_RUNTIME_DIR: runtimeDir, [PROFILE_FROM_START]: '1' }
        : { ...inherited, GDHARNESS_RUNTIME_DIR: runtimeDir },
    },
  );
  let said = '';
  game.stdout.on('data', (chunk: Buffer) => {
    said += String(chunk);
  });
  game.stderr.on('data', (chunk: Buffer) => {
    said += String(chunk);
  });
  const limit = setTimeout(() => game.kill(), 30_000);
  await new Promise<void>((done) => {
    game.on('close', () => {
      done();
    });
  });
  clearTimeout(limit);
  return said;
}

/** A process that opens [param path], says so, and keeps it open for [param ms]. */
async function aReaderHolding(path: string, ms: number): Promise<ChildProcess> {
  const holder = spawnHidden(
    process.execPath,
    [
      '-e',
      `const fs = require('fs'); const fd = fs.openSync(${JSON.stringify(path)}, 'r'); console.log('held'); setTimeout(() => fs.closeSync(fd), ${String(ms)});`,
    ],
    { stdio: ['ignore', 'pipe', 'inherit'] },
  );
  await new Promise<void>((settle, reject) => {
    holder.stdout.once('data', () => {
      settle();
    });
    holder.once('exit', () => {
      reject(new Error('the holder exited before it held the file'));
    });
  });
  return holder;
}

/**
 * A profile file is written over while another process has it open, and a write that cannot be
 * made is answered rather than thrown.
 *
 * The keeper writes the file and the server reads it each time a profile is asked for, and Windows
 * refuses a rename over a file another process has open. The refusal was thrown in the keeper, which
 * ended it: the Windows leg then polled a running game for a minute and was told every time that it
 * had not connected. A holder process stands in for the server's read, held for less than the wait
 * and then for longer. Elsewhere the rename goes through while held, and the same answers say so.
 */
export async function testAProfileIsWrittenPastAReader(): Promise<void> {
  const holding = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-profile-held-'));
  const path = join(holding, 'profile.json');
  const waiting = { connected: false, listeningSince: 1 } as const;
  const summed = (frames: number): Parameters<typeof writeProfileFile>[1] => ({
    connected: true,
    startedAt: 1,
    lastFrameAt: 2,
    frames,
    complete: false,
    functions: {},
    unreadable: 0,
  });
  const heldFor = async (ms: number): Promise<ChildProcess> => await aReaderHolding(path, ms);
  const finished = async (holder: ChildProcess): Promise<void> => {
    if (holder.exitCode === null) {
      await new Promise((settle) => {
        holder.once('exit', settle);
      });
    }
  };
  try {
    assert.equal(writeProfileFile(path, waiting), true, 'a file nobody holds is written');

    const briefly = await heldFor(300);
    assert.equal(writeProfileFile(path, summed(5)), true, 'a reader holding the file briefly is waited out');
    assert.equal(get(readProfileFile(path), 'frames'), 5, 'and the file is the one written');
    await finished(briefly);

    const long = await heldFor(4000);
    const began = Date.now();
    const written = writeProfileFile(path, summed(9));
    const tookMs = Date.now() - began;
    await finished(long);
    assert.equal(
      written,
      process.platform !== 'win32',
      `held past the wait: refused on Windows, written elsewhere (${String(tookMs)}ms)`,
    );
    assert.equal(
      get(readProfileFile(path), 'frames'),
      process.platform === 'win32' ? 5 : 9,
      'a refused write leaves the file as it was, whole',
    );
    assert.ok(tookMs < 3000, `and gives up within its wait rather than with the holder: ${String(tookMs)}ms`);
    assert.deepEqual(
      readdirSync(holding).filter((name) => name.endsWith('.partial')),
      [],
      'leaving nothing half-written beside it',
    );
  } finally {
    sweep(holding);
  }
}

/**
 * A profiled run's keeper never sleeps for a held profile file while its game runs.
 *
 * On Windows every line a kept game prints waits for its keeper to read it. A keeper that waited
 * out a reader of the profile with its thread asleep held the game for up to a second a write. The
 * thread's longest gap between two turns shows such a sleep. The totals a reader held off still
 * reach the file, and the ones standing as the game exits are written before the keeper goes.
 */
export async function testAProfiledRunsKeeperNeverSleepsForAHeldProfile(): Promise<void> {
  const holding = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-profile-writer-'));
  const path = join(holding, 'profile.json');
  const summed = (frames: number): Parameters<ReturnType<typeof profileFileWriter>['changed']>[0] => ({
    startedAt: 1,
    lastFrameAt: 2,
    frames,
    complete: false,
    functions: {},
    unreadable: 0,
  });
  const frames = (): unknown => get(readProfileFile(path), 'frames');
  let longestGapMs = 0;
  let turned = Date.now();
  const beat = setInterval(() => {
    longestGapMs = Math.max(longestGapMs, Date.now() - turned);
    turned = Date.now();
  }, 10);
  try {
    assert.equal(writeProfileFile(path, { connected: false, listeningSince: 1 }), true, 'the file is there');
    const writer = profileFileWriter(path);
    const reader = await aReaderHolding(path, 2500);
    longestGapMs = 0;
    turned = Date.now();
    writer.changed(summed(3));
    assert.ok(
      await answeredWithin(() => (frames() === 3 ? true : undefined), 15_000),
      'the totals a reader held off reach the file once it lets go',
    );
    assert.ok(
      longestGapMs < 700,
      `and the thread never slept for the held file: ${String(longestGapMs)}ms between two turns`,
    );
    if (reader.exitCode === null) {
      await new Promise((settle) => {
        reader.once('exit', settle);
      });
    }

    writer.changed(summed(4));
    writer.finish(null);
    assert.equal(frames(), 4, 'totals still waiting for their write are written as the game exits');

    const second = profileFileWriter(path);
    second.changed(summed(6));
    second.finish(summed(9));
    assert.equal(frames(), 9, 'and the totals given as it exits are the ones the file ends on');
    await delay(700);
    assert.equal(frames(), 9, 'with no earlier ones written after them');
  } finally {
    clearInterval(beat);
    sweep(holding);
  }
}

/**
 * A profiled game goes on printing while a reader holds its profile file.
 *
 * On Windows every line a kept game prints waits for its keeper to read it, so a keeper asleep for
 * the held file stalls the game for as long as it sleeps. The game prints its clock every 10 ms in
 * lines long enough to fill the pipe at once, and the longest gap between two lines shows a stall.
 * Elsewhere the write goes through while the file is held, and the same gap stays short.
 */
export async function testAProfiledGameIsNotHeldByAReaderOfItsProfile(): Promise<void> {
  const engine = resolveGodotPath();
  if (!engine) {
    if (process.env['GDHARNESS_REQUIRE_GODOT']) {
      throw new Error('GDHARNESS_REQUIRE_GODOT is set and GODOT_PATH names no existing file.');
    }
    console.log('profiled game beside a held profile regression skipped (Godot not found)');
    return;
  }
  const project = mkdtempSync(join(tmpdir(), 'gdharness-profile-reader-'));
  const runtimeDir = mkdtempSync(join(tmpdir(), 'gdharness-profile-reader-rt-'));
  try {
    writeFileSync(
      join(project, 'project.godot'),
      '; Engine configuration file.\nconfig_version=5\n\n[application]\nconfig/name="HeldProfile"\n' +
        'run/main_scene="res://main.tscn"\n',
    );
    writeFileSync(
      join(project, 'main.gd'),
      [
        'extends Node',
        '',
        'var line: String = "x".repeat(4000)',
        'var started: int = 0',
        'var printed: int = 0',
        '',
        '',
        'func _ready() -> void:',
        '\tstarted = Time.get_ticks_msec()',
        '',
        '',
        'func _process(_delta: float) -> void:',
        '\tvar now: int = Time.get_ticks_msec()',
        '\tif now - printed >= 10:',
        '\t\tprinted = now',
        '\t\tprint("tick %d %s" % [now, line])',
        '\tif now - started > 6000:',
        '\t\tget_tree().quit()',
        '',
      ].join('\n'),
    );
    writeFileSync(
      join(project, 'main.tscn'),
      '[gd_scene load_steps=2 format=3]\n\n[ext_resource type="Script" path="res://main.gd" id="1"]\n\n' +
        '[node name="Main" type="Node"]\nscript = ExtResource("1")\n',
    );
    const server = new ServerProcess({
      env: { GODOT_PATH: engine, GDHARNESS_RUNTIME_DIR: runtimeDir, GDHARNESS_PROJECT: project },
    });
    try {
      await server.initialize('regression-test');
      const call = async (args: Record<string, unknown>): Promise<string> =>
        textOf(
          await server.request('tools/call', { name: 'editor_run', arguments: args }, ENGINE_CALL_TIMEOUT_MS),
        ) ?? '';
      const answer = await call({
        op: 'start',
        projectPath: project,
        headless: true,
        profile: true,
        runtimeWaitMs: 0,
      });
      assert.match(answer, /"started": true/, answer);
      const transcript = text(get(JSON.parse(answer) as unknown, 'transcript'));
      const path = profilePath(transcript);
      assert.ok(
        await answeredWithin(() => (readProfileFile(path)?.connected === true ? true : undefined), 30_000),
        `the game's totals reach the profile: ${answer}`,
      );
      const reader = await aReaderHolding(path, 2500);
      const waited = await call({ op: 'wait', timeoutMs: 60_000 });
      assert.match(waited, /"running": false/, `the run ended: ${waited}`);
      if (reader.exitCode === null) {
        await new Promise((settle) => {
          reader.once('exit', settle);
        });
      }
      const ticks = [...readFileSync(transcript, 'utf8').matchAll(/^tick (\d+) /gmu)].map((m) =>
        Number(m[1]),
      );
      assert.ok(ticks.length > 100, `the game printed as it ran: ${String(ticks.length)} lines`);
      // The first half second is the engine starting, which no reader holds.
      const settled = ticks.filter((tick) => tick - (ticks[0] ?? 0) >= 500);
      const longest = Math.max(...settled.slice(1).map((tick, index) => tick - (settled[index] ?? tick)));
      assert.ok(
        longest < 700,
        `the game never waited for the held file: ${String(longest)}ms between two lines`,
      );
    } finally {
      await server.stop();
    }
  } finally {
    sweep(project);
    sweep(runtimeDir);
  }
}

/**
 * A run note is never read half-written while it is rewritten.
 *
 * Every server of a project reads its run note, and the keeper rewrites it as the run ends. Written
 * in place, the note is empty between the truncate and the write: measured on Windows, about one
 * read in twelve that overlapped a rewrite failed to parse, and a reader takes a note it cannot read
 * for no note, so a start could take a running game for none and start a second beside it. A reader
 * in another process parses the note in a loop while it is rewritten, and every read must parse.
 *
 * Rewritten under Node, from the source bundled for it, because that is what writes the note in use
 * and the runtime is what decides it: a note Node rewrote in place tore about one read in fourteen,
 * and the same rewrite from Bun tore none, so a writer running in this suite's own process could not
 * fail.
 */
export async function testARunNoteIsNeverReadHalfWritten(): Promise<void> {
  const runtimeDir = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-whole-note-'));
  const project = join(runtimeDir, 'project');
  const had = process.env['GDHARNESS_RUNTIME_DIR'];
  process.env['GDHARNESS_RUNTIME_DIR'] = runtimeDir;
  try {
    const record = {
      pid: process.pid,
      transcript: join(runtimeDir, 'run.log'),
      startedAt: Date.now(),
      startedBy: Date.now(),
      projectPath: project,
      arguments: ['--headless', '--path', project],
      command: process.execPath,
    };
    writeRunRecord(record);
    const runs = dirname(runRecordPath(project, runtimeDir));
    // Every note a server reads that another process writes: the run's, its ending, the editor-played
    // run's and which run a server started last. Rewritten in turn, so each is read mid-rewrite.
    const entry = join(runtimeDir, 'rewrite.ts');
    writeFileSync(
      entry,
      'import { recordRunEnded, writeEditorRunNote, writeLatestRun, writeRunRecord } from ' +
        `${JSON.stringify(resolve('src', 'run-record.ts'))};\n` +
        "import { existsSync } from 'node:fs';\n" +
        'const record = JSON.parse(process.argv[2]);\n' +
        'const stop = process.argv[3];\n' +
        'let rewrites = 0;\n' +
        'for (const end = Date.now() + 60000; Date.now() < end && !existsSync(stop); rewrites += 1) {\n' +
        '  const startedAt = record.startedAt + rewrites;\n' +
        '  writeRunRecord({ ...record, startedAt });\n' +
        '  recordRunEnded({ ...record, startedAt }, { exitCode: 0, exitSignal: null });\n' +
        '  writeEditorRunNote({ projectPath: record.projectPath, transcript: record.transcript, startedAt });\n' +
        '  writeLatestRun(record.projectPath, { projectPath: record.projectPath, pid: record.pid, startedAt });\n' +
        "  if (rewrites === 0) console.log('rewriting');\n" +
        '}\n' +
        'console.log(rewrites);\n',
    );
    const stop = join(runtimeDir, 'stop');
    // When each part ended, said with the answer: on a Windows runner the case once took 46 seconds
    // and nothing said which part held it.
    const began = Date.now();
    const phases: string[] = [];
    const mark = (phase: string): void => {
      phases.push(`${phase} at ${String(Date.now() - began)}ms`);
    };
    const built = await Bun.build({
      entrypoints: [entry],
      target: 'node',
      outdir: join(runtimeDir, 'built'),
    });
    assert.ok(built.success, `the rewriter bundles: ${built.logs.map(String).join('\n')}`);
    mark('bundled');
    const rewriter = spawnHidden(
      'node',
      [join(runtimeDir, 'built', 'rewrite.js'), JSON.stringify(record), stop],
      {
        env: { ...process.env, GDHARNESS_RUNTIME_DIR: runtimeDir },
        stdio: ['ignore', 'pipe', 'inherit'],
      },
    );
    let rewrites = '';
    // The reader starts once every note is being rewritten rather than beside the start of Node,
    // which on a Windows runner took longer than the whole read: the reader saw one note.
    const rewriting = new Promise<void>((started, failed) => {
      rewriter.stdout.on('data', (chunk: Buffer) => {
        rewrites += chunk.toString();
        if (rewrites.includes('rewriting\n')) {
          started();
        }
      });
      rewriter.once('close', () => {
        failed(new Error(`the rewriter ended before it rewrote: ${rewrites}`));
      });
    });
    const rewritten = new Promise((settle) => {
      rewriter.once('close', settle);
    });
    await rewriting;
    mark('rewriting');
    // The reader counts the versions it parsed, which is what says its reads overlapped rewrites. The
    // writer's own count does not: a write waits out a reader holding the note on Windows, so the
    // reader slows the writer, and a runner that made 90 rounds failed a floor on rounds while every
    // one of its reads parsed. It reads for two seconds and then on until it has met ten versions,
    // because the rate is the runner's: one took 25 seconds over the first round and made one more
    // in the two seconds the reader was given, every read parsing.
    const reader = spawnHidden(
      process.execPath,
      [
        '-e',
        `const fs = require('fs'); const path = require('path'); const dir = ${JSON.stringify(runs)}; const seen = { parsed: 0 }; const notes = new Set(); const versions = new Set(); const least = Date.now() + 2000; const end = Date.now() + 30000; while (Date.now() < end && (Date.now() < least || versions.size < 10)) { for (const name of fs.readdirSync(dir)) { if (!name.endsWith('.json')) continue; try { const note = JSON.parse(fs.readFileSync(path.join(dir, name), 'utf8')); seen.parsed += 1; notes.add(name.split('-')[0]); versions.add(name.split('-')[0] + note.startedAt); } catch (e) { const kind = name.split('-')[0] + ' ' + (e.code ?? 'torn'); seen[kind] = (seen[kind] ?? 0) + 1; } } } seen.notes = notes.size; seen.versions = versions.size; console.log(JSON.stringify(seen));`,
      ],
      { stdio: ['ignore', 'pipe', 'inherit'] },
    );
    let said = '';
    reader.stdout.on('data', (chunk: Buffer) => {
      said += chunk.toString();
    });
    // Closed rather than exited, which can come before what it printed has been read.
    await new Promise((settle) => {
      reader.once('close', settle);
    });
    mark('read');
    writeFileSync(stop, '');
    await rewritten;
    mark('rewriter ended');
    const count = Number(rewrites.replace('rewriting\n', ''));
    const timing = `${String(count)} rounds of rewrites; ${phases.join(', ')}`;
    if (Date.now() - began > 10_000) {
      console.log(`run note race regression took long: ${timing}`);
    }
    const seen = asObject(JSON.parse(said), 'what the reader saw');
    assert.ok(Number(seen['parsed'] ?? 0) > 100, `the reader read the notes throughout: ${said}; ${timing}`);
    assert.equal(seen['notes'], 3, `the run note, the editor-played run's and the latest run's: ${said}`);
    // Ten versions across the three notes is the reader having met the notes mid-rewrite many times
    // over. One version each is a reader that ran beside a writer that had stopped.
    assert.ok(
      Number(seen['versions'] ?? 0) >= 10,
      `the reader met the notes as they were rewritten: ${said}; ${timing}`,
    );
    assert.deepEqual(
      Object.keys(seen),
      ['parsed', 'notes', 'versions'],
      `and every read parsed: ${said}; ${timing}`,
    );
  } finally {
    if (had === undefined) {
      delete process.env['GDHARNESS_RUNTIME_DIR'];
    } else {
      process.env['GDHARNESS_RUNTIME_DIR'] = had;
    }
    sweep(runtimeDir);
  }
}

/**
 * Suites handed to editor_run start play in the tests addon's scene, where the profiler sees them.
 *
 * A suite run by gdharness test or project_test is a `-s` script, which the profiler never attaches
 * to, so a game wanting its suites' cost by function kept a bench scene and a runner of its own.
 * Asserted on what only a played, profiled run has: the suite's own functions in the profile, with
 * their calls. One suite steps a callable a frame through GdhBench, which stops on the step's false.
 * The refusals are asserted on a project without the scene, and with arguments suites cannot take.
 */
export async function testSuitesPlayInASceneTheProfilerSees(): Promise<void> {
  const engine = resolveGodotPath();
  const gdunit = process.env['GDUNIT4_PATH'];
  if (!engine || !gdunit || !existsSync(join(gdunit, 'bin', 'GdUnitCmdTool.gd'))) {
    if (process.env['GDHARNESS_REQUIRE_GODOT']) {
      throw new Error('GDHARNESS_REQUIRE_GODOT is set and GODOT_PATH or GDUNIT4_PATH names nothing usable.');
    }
    console.log('suites scene regression skipped (Godot or gdUnit4 not found)');
    return;
  }
  const project = mkdtempSync(join(tmpdir(), 'gdharness-suites-scene-'));
  const bare = mkdtempSync(join(tmpdir(), 'gdharness-suites-bare-'));
  const runtimeDir = mkdtempSync(join(tmpdir(), 'gdharness-suites-rt-'));
  const settings = (name: string): string =>
    `; Engine configuration file.\nconfig_version=5\n\n[application]\nconfig/name="${name}"\n\n[autoload]\n\nGdharnessRuntime="*res://addons/gdharness_runtime/runtime_autoload.gd"\n`;
  try {
    for (const dir of [project, bare]) {
      cpSync(gdunit, join(dir, 'addons', 'gdUnit4'), { recursive: true });
      cpSync(join('src', 'godot', 'addons', 'gdharness_runtime'), join(dir, 'addons', 'gdharness_runtime'), {
        recursive: true,
      });
      mkdirSync(join(dir, 'tests'));
      writeFileSync(
        join(dir, 'tests', 'quick_test.gd'),
        'extends GdUnitTestSuite\n\n\nfunc test_passes() -> void:\n\tassert_bool(true).is_true()\n',
      );
    }
    writeFileSync(join(project, 'project.godot'), settings('SuitesScene'));
    writeFileSync(join(bare, 'project.godot'), settings('SuitesBare'));
    cpSync(join('src', 'godot', 'addons', 'gdharness_tests'), join(project, 'addons', 'gdharness_tests'), {
      recursive: true,
    });
    mkdirSync(join(project, 'tests', 'heavy'));
    writeFileSync(
      join(project, 'tests', 'heavy', 'heavy_test.gd'),
      [
        'class_name HeavyTest',
        'extends GdUnitTestSuite',
        '',
        'var _stepped: int = 0',
        '',
        '',
        'func churn(rounds: int) -> int:',
        '\tvar sum: int = 0',
        '\tfor i: int in rounds:',
        '\t\tsum += i % 7',
        '\treturn sum',
        '',
        '',
        // Work the clock can measure: the engine's totals keep the busiest functions up to a cap,
        // and a step taking no time lost its place to compiled functions that never ran.
        'func step() -> bool:',
        '\t_stepped += 1',
        '\tvar spent: int = 0',
        '\tfor i: int in 20000:',
        '\t\tspent += i % 3',
        '\treturn _stepped < 4 and spent > 0',
        '',
        '',
        'func test_churns() -> void:',
        '\tassert_int(churn(100000)).is_greater(0)',
        '',
        '',
        'func test_steps_a_frame_until_told_to_stop() -> void:',
        '\tvar timed: Dictionary = await GdhBench.each_frame(get_tree(), 10, step)',
        '\tprint("stepped %d" % timed["steps"])',
        '\tassert_int(timed["steps"]).is_equal(4)',
        '\tassert_float(timed["ms_each"]).is_greater_equal(0.0)',
        '',
      ].join('\n'),
    );
    const server = new ServerProcess({
      env: { GODOT_PATH: engine, GDHARNESS_RUNTIME_DIR: runtimeDir, GDHARNESS_PROJECT: project },
    });
    try {
      await server.initialize('regression-test');
      const call = async (tool: string, args: Record<string, unknown>): Promise<string> =>
        textOf(await server.request('tools/call', { name: tool, arguments: args }, ENGINE_CALL_TIMEOUT_MS)) ??
        '';

      const refusals: [Record<string, unknown>, RegExp][] = [
        [{ op: 'check', projectPath: project, suites: 'tests' }, /^editor_run check does not take suites\./],
        // A scene not there is refused before an engine is started on it, for both.
        [
          { op: 'start', projectPath: project, scene: 'gone.tscn' },
          /^No scene at res:\/\/gone\.tscn in the project/,
        ],
        [
          { op: 'check', projectPath: project, scene: 'gone.tscn' },
          /^No scene at res:\/\/gone\.tscn in the project/,
        ],
        [
          { op: 'start', projectPath: project, suites: 'tests', scene: 'a.tscn' },
          /takes no scene and no executable/,
        ],
        [
          { op: 'start', projectPath: project, suites: [] },
          /^suites is an empty list: name a suite file or a directory\./,
        ],
        [
          { op: 'start', projectPath: project, suites: ['tests/gone_test.gd'] },
          /^Nothing at res:\/\/tests\/gone_test\.gd/,
        ],
        // project_test's path takes one case after a script, and the suites scene plays whole suites.
        [
          { op: 'start', projectPath: project, suites: ['tests/heavy/heavy_test.gd:test_churns'] },
          /^suites plays whole suites, and tests\/heavy\/heavy_test\.gd:test_churns names one case: name the file, tests\/heavy\/heavy_test\.gd, to play every case in it, or run the case alone with project_test, whose path takes tests\/heavy\/heavy_test\.gd:test_churns\.$/m,
        ],
        [
          { op: 'start', projectPath: bare, suites: 'tests' },
          /^The project has no addons\/gdharness_tests\/suites\.tscn[\s\S]*upgrade/,
        ],
      ];
      for (const [args, said] of refusals) {
        const answer = await call('editor_run', args);
        assert.match(answer, said, `${JSON.stringify(args)}: ${answer}`);
      }

      const started = await call('editor_run', {
        op: 'start',
        projectPath: project,
        suites: ['tests'],
        headless: true,
        profile: true,
        runtimeWaitMs: 0,
      });
      assert.match(started, /"started": true/, started);
      const waited = await call('editor_run', { op: 'wait', timeoutMs: 120_000 });
      assert.match(waited, /"running": false/, `the suites ran to their end: ${waited}`);
      assert.match(waited, /"exitCode": 0/, `and gdUnit4 passed them: ${waited}`);
      const printed = await call('editor_output', {});
      assert.match(printed, /stepped 4/, `GdhBench stopped on the step's false: ${printed}`);
      assert.match(printed, /test_churns/, printed);
      assert.match(printed, /test_passes/, `the directory's other suite ran too: ${printed}`);

      // Every function, since gdUnit4's own come first by self time and the step costs next to nothing.
      const profiled: unknown = JSON.parse(await call('editor_run', { op: 'profile', limit: 5000 }));
      const shown = JSON.stringify(profiled);
      const rows = asArray(get(profiled, 'functions'));
      const row = (name: string): unknown => rows.find((one) => get(one, 'function') === name);
      assert.deepEqual(
        [get(row('HeavyTest.churn'), 'script'), get(row('HeavyTest.churn'), 'calls')],
        ['res://tests/heavy/heavy_test.gd', 1],
        `the suite's own function, called once by its case: ${shown}`,
      );
      assert.equal(get(row('HeavyTest.step'), 'calls'), 4, `stepped once a frame, four times: ${shown}`);
      // The directory's suites compiled as one script first, as gdharness test compiles them, so
      // gdUnit4's scan finds each compiled. Each compiled alone, its loads took 274 ms here against
      // 0.14 ms after a compile together of 46.
      const together = row('compiled_together');
      const loads = row('GdUnitTestSuiteScanner.load_with_disabled_warnings');
      assert.equal(get(together, 'calls'), 1, shown);
      assert.ok(
        asNumber(get(loads, 'totalMs')) < asNumber(get(together, 'totalMs')),
        `gdUnit4's loads took a fraction of the compile together: ${shown}`,
      );
    } finally {
      await server.stop();
    }
  } finally {
    sweep(project);
    sweep(bare);
    sweep(runtimeDir);
  }
}

/**
 * A run started with profile: true answers which GDScript functions took its time.
 *
 * The keeper is the game's debugger and sums the engine's own script profiler. Four runs, because
 * each holds a different amount of the truth:
 * - a scene that does its work in _ready and quits, with the runtime addon, which switches the
 *   profiler off as the game leaves so the engine sends its totals. It must come back complete
 *   with exact call counts.
 * - the same scene with no runtime addon, whose one frame the engine drops at exit. It must say so
 *   rather than answer an empty table as a run that ran nothing.
 * - a scene that runs thirty frames with no addon, which is the frames summed and must say so
 * - a run started without profile, which is refused.
 */
export async function testAProfiledRunNamesWhereItsTimeWent(): Promise<void> {
  const engine = resolveGodotPath();
  if (!engine) {
    if (process.env['GDHARNESS_REQUIRE_GODOT']) {
      throw new Error('GDHARNESS_REQUIRE_GODOT is set and GODOT_PATH names no existing file.');
    }
    console.log('profiled run regression skipped (Godot not found)');
    return;
  }
  const project = mkdtempSync(join(tmpdir(), 'gdharness-profiled-'));
  const runtimeDir = mkdtempSync(join(tmpdir(), 'gdharness-profiled-rt-'));
  try {
    writeTheProfiledProject(project);
    const server = new ServerProcess({
      env: { GODOT_PATH: engine, GDHARNESS_RUNTIME_DIR: runtimeDir, GDHARNESS_PROJECT: project },
    });
    try {
      await server.initialize('regression-test');
      const runs = profiledRunsOn(server, project);
      await checksTheWholeProfile(runs);
      await checksTheBurstProfile(runs);
      await checksProfilesWithoutTheEnginesTotals(runs);
      await checksSummedFrames(runs);
      await checksShedAndFannedProfiles(runs);
      await checksAStoppedRunsProfile(runs);
    } finally {
      await server.stop();
    }
  } finally {
    sweep(project);
    sweep(runtimeDir);
  }
}

/** Four workers, as a hosted runner has, so the fanned scene meets the same pool everywhere. */
function profiledSettings(addon: boolean): string {
  return (
    '; Engine configuration file.\nconfig_version=5\n\n[application]\nconfig/name="Profiled"\n\n[threading]\n\nworker_pool/max_threads=4\n' +
    (addon ? '\n[autoload]\n\nGdharnessRuntime="*res://addons/gdharness_runtime/runtime_autoload.gd"\n' : '')
  );
}

/** Writes the scenes and scripts the profiled-run checks play, with the runtime addon enabled. */
function writeTheProfiledProject(project: string): void {
  const settings = profiledSettings;
  const scene = (name: string, script: string): void => {
    writeFileSync(
      join(project, 'harness', `${name}.tscn`),
      `[gd_scene load_steps=2 format=3]\n\n[ext_resource type="Script" path="res://harness/${script}" id="1"]\n\n[node name="Run" type="Node"]\nscript = ExtResource("1")\n`,
    );
  };
  cpSync(join('src', 'godot', 'addons', 'gdharness_runtime'), join(project, 'addons', 'gdharness_runtime'), {
    recursive: true,
  });
  writeFileSync(join(project, 'project.godot'), settings(true));
  mkdirSync(join(project, 'harness'));
  writeFileSync(
    join(project, 'harness', 'work.gd'),
    [
      'class_name Work',
      'extends "res://harness/league.gd"',
      '',
      '',
      'static func square(n: int) -> int:',
      '\treturn n * n',
      '',
      '',
      'func busy(rounds: int) -> int:',
      '\tvar sum := 0',
      '\tfor i in rounds:',
      '\t\tsum += Work.square(i)',
      '\treturn sum + ranked(range(50)).front()',
      '',
      '',
      'func _ready() -> void:',
      '\tprint(busy(200000), bout(100000))',
      '\t# ranked(this comment is not a call)',
      '\tprint(ranked([3, 1, 2]), "ranked(nor this string)")',
      '\tget_tree().quit()',
      '',
      '',
      'func ranked(values: Array) -> Array:',
      '\tvar by_size := func larger(a: int, b: int) -> bool: return a > b',
      '\tvalues.sort_custom(by_size)',
      '\tvalues.sort_custom(func(a: int, b: int) -> bool: return a < b)',
      '\treturn values',
      '',
      '',
      'func bout(rounds: int) -> int:',
      '\treturn super(rounds) + 1',
      '',
    ].join('\n'),
  );
  writeFileSync(
    join(project, 'harness', 'league.gd'),
    [
      'class_name League',
      'extends Node',
      '',
      '',
      'func bout(rounds: int) -> int:',
      '\tvar sum := 0',
      '\tfor i in rounds:',
      '\t\tsum += i % 7',
      '\treturn sum',
      '',
    ].join('\n'),
  );
  writeFileSync(
    join(project, 'harness', 'frames.gd'),
    [
      'extends Node',
      '',
      'var frames := 0',
      '',
      '',
      // Paced, because a headless game draws as fast as it can: unpaced, its 30 frames ended
      // before the profiler came on with no runtime addon holding the start, on a loaded runner.
      'func _ready() -> void:',
      '\tEngine.max_fps = 15',
      '',
      '',
      'func each_frame() -> void:',
      '\tframes += 1',
      '',
      '',
      'func _process(_delta: float) -> void:',
      '\teach_frame()',
      '\tif frames == 30:',
      '\t\tget_tree().quit()',
      '',
    ].join('\n'),
  );
  scene('once', 'work.gd');
  scene('frames', 'frames.gd');
  // A scene that sends the runtime away and goes on, as a project keeping it out of a scene can.
  writeFileSync(
    join(project, 'harness', 'shed.gd'),
    [
      'extends Node',
      '',
      'var frames := 0',
      '',
      '',
      'func each_frame() -> void:',
      '\tframes += 1',
      '',
      '',
      'func _ready() -> void:',
      '\tget_node("/root/GdharnessRuntime").queue_free()',
      '',
      '',
      'func _process(_delta: float) -> void:',
      '\teach_frame()',
      '\tif frames == 30:',
      '\t\tget_tree().quit()',
      '',
    ].join('\n'),
  );
  scene('shed', 'shed.gd');
  // More functions in one frame than the game's debugger queue holds names for.
  const many = 2500;
  writeFileSync(
    join(project, 'harness', 'burst.gd'),
    [
      'extends Node',
      '',
      ...Array.from({ length: many }, (_, i) => `func f${i}() -> int:\n\treturn ${i}\n`),
      'func _ready() -> void:',
      '\tvar sum := 0',
      ...Array.from({ length: many }, (_, i) => `\tsum += f${i}()`),
      '\tprint(sum)',
      '',
      '',
      // A few frames more, so the totals at the exit name nothing new and arrive whatever the
      // first frame lost: what they carry is then what the first frame's names left behind.
      'var frames := 0',
      '',
      '',
      'func _process(_delta: float) -> void:',
      '\tframes += 1',
      '\tif frames == 5:',
      '\t\tget_tree().quit()',
      '',
    ].join('\n'),
  );
  scene('burst', 'burst.gd');
  // A run that goes on until it is stopped and reads a property through its get block every frame.
  writeFileSync(
    join(project, 'harness', 'kept.gd'),
    [
      'extends Node',
      '',
      'var _pace := 3',
      'var pace: int:',
      '\tget:',
      '\t\treturn _pace * 2',
      'var frames := 0',
      '',
      '',
      'func each_frame() -> int:',
      '\tframes += 1',
      '\treturn pace',
      '',
      '',
      'func _process(_delta: float) -> void:',
      '\teach_frame()',
      '',
    ].join('\n'),
  );
  scene('kept', 'kept.gd');
  // Eight tasks across the worker threads while the main thread waits on them, then quits. High
  // priority, because the pool gives low-priority tasks threading/worker_pool/low_priority_thread_ratio
  // of its threads, 0.3 by default: one thread on a four-core runner, which ran the eight in turn and
  // summed to no more than the wait. Long enough that the fan-out outlasts the start before it.
  writeFileSync(
    join(project, 'harness', 'fanned.gd'),
    [
      'extends Node',
      '',
      'var frames := 0',
      '',
      '',
      'func spin(_index: int) -> void:',
      '\tvar sum := 0',
      '\tfor i in 5000000:',
      '\t\tsum += i % 7',
      '\tif sum < 0:',
      '\t\tprint(sum)',
      '',
      '',
      'func fan_out() -> void:',
      '\tWorkerThreadPool.wait_for_group_task_completion(WorkerThreadPool.add_group_task(spin, 8, -1, true))',
      '',
      '',
      'func _process(_delta: float) -> void:',
      '\tframes += 1',
      '\tif frames == 3:',
      '\t\tfan_out()',
      '\tif frames == 5:',
      '\t\tget_tree().quit()',
      '',
    ].join('\n'),
  );
  scene('fanned', 'fanned.gd');
}

/** What the profiled-run checks share: the server, the project and the answer of the last start. */
interface ProfiledRuns {
  server: ServerProcess;
  project: string;
  started: unknown;
  call: (args: Record<string, unknown>) => Promise<string>;
  profiledRun: (sceneName: string, profile: boolean, asked?: Record<string, unknown>) => Promise<unknown>;
}

/** The calls of [param server] for profiled runs of [param project]. */
function profiledRunsOn(server: ServerProcess, project: string): ProfiledRuns {
  const call = async (args: Record<string, unknown>): Promise<string> =>
    textOf(
      await server.request('tools/call', { name: 'editor_run', arguments: args }, ENGINE_CALL_TIMEOUT_MS),
    ) ?? '';
  const runs: ProfiledRuns = {
    server,
    project,
    started: null,
    call,
    profiledRun: async (sceneName, profile, asked = {}) => {
      const answer = await call({
        op: 'start',
        projectPath: project,
        scene: `harness/${sceneName}.tscn`,
        headless: true,
        profile,
        runtimeWaitMs: 0,
      });
      assert.match(answer, /"started": true/, answer);
      runs.started = JSON.parse(answer) as unknown;
      const waited = await call({ op: 'wait', timeoutMs: 60_000 });
      assert.match(waited, /"running": false/, `the run ended: ${waited}`);
      const answered = await call({ op: 'profile', limit: 10, ...asked });
      return answered.trimStart().startsWith('{') ? (JSON.parse(answered) as unknown) : answered;
    },
  };
  return runs;
}

/** The scene that works in _ready, with the runtime addon, comes back complete with exact calls. */
async function checksTheWholeProfile(runs: ProfiledRuns): Promise<void> {
  const { server, profiledRun } = runs;
  // A folder beside the project, reached through a link, whose script calls the function asked for.
  const beside = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-profiled-beside-'));
  writeFileSync(join(beside, 'o.gd'), 'extends Node\n\n\nfunc other() -> void:\n\tranked([])\n');
  symlinkSync(beside, join(runs.project, 'shared'), 'junction');
  let whole: unknown;
  try {
    whole = await profiledRun('once', true, { callersOf: 'ranked', limit: 100 });
  } finally {
    rmSync(join(runs.project, 'shared'), { recursive: true, force: true });
    sweep(beside);
  }
  const wholeShown = JSON.stringify(whole);
  assert.equal(
    get(runs.started, 'profile', 'on'),
    true,
    `the start says the profiler is on: ${JSON.stringify(runs.started)}`,
  );
  assert.match(
    String(get(runs.started, 'profile', 'totals')),
    /the process that keeps the run.*replace the sum when the game quits\.$/,
    JSON.stringify(runs.started),
  );
  assert.equal(get(whole, 'through'), 'gdharness', wholeShown);
  assert.equal(get(whole, 'connected'), true, wholeShown);
  assert.equal(get(whole, 'complete'), true, `the runtime addon sent the engine's totals: ${wholeShown}`);
  assert.match(
    String(get(whole, 'note')),
    /^One function calls through super, marked selfIncludesSuper/,
    wholeShown,
  );
  const rows = asArray(get(whole, 'functions'));
  const row = (name: string): unknown => rows.find((one) => get(one, 'function') === name);
  assert.deepEqual(
    [get(row('Work.square'), 'script'), get(row('Work.square'), 'line'), get(row('Work.square'), 'calls')],
    ['res://harness/work.gd', 6, 200000],
    `square, at the line its body starts, called once per round: ${wholeShown}`,
  );
  assert.deepEqual(
    [get(row('Work.busy'), 'line'), get(row('Work.busy'), 'calls')],
    [10, 1],
    `busy, called once from _ready: ${wholeShown}`,
  );
  const selves = rows.map((one) => Number(get(one, 'selfMs')));
  assert.deepEqual(
    selves,
    [...selves].toSorted((a, b) => b - a),
    `sorted by self time: ${wholeShown}`,
  );
  assert.ok(Number(get(whole, 'scriptMs')) > 0, wholeShown);
  // The runtime addon measured what a call costs the profiler as it went on, and its measuring is
  // not among the game's functions.
  assert.ok(Number(get(whole, 'perCallOverheadUs')) > 0, `the profiler's cost a call: ${wholeShown}`);
  assert.deepEqual(
    rows
      .map((one) => String(get(one, 'function')))
      .filter((name) => name === '_profiler_probe' || name === '_calibrate_the_profiler'),
    [],
    wholeShown,
  );
  // The keeper answered the game's word that the totals were sent, so it did not wait out its
  // deadline and say it could not confirm them.
  const printed =
    textOf(
      await server.request('tools/call', { name: 'editor_output', arguments: {} }, ENGINE_CALL_TIMEOUT_MS),
    ) ?? '';
  assert.match(printed, /\[gdharness\] runtime listening/, printed);
  assert.doesNotMatch(printed, /did not confirm the profiler's totals/, printed);

  // The lambda as the engine names it, which is anonymous, placed in the function written around it.
  // Both kinds: a lambda given a name of its own, and an anonymous one.
  const lambdas = rows
    .filter((one) => String(get(one, 'function')).includes('lambda'))
    .map((one) => [get(one, 'line'), get(one, 'within'), Number(get(one, 'calls')) > 50]);
  assert.deepEqual(
    lambdas.toSorted((a, b) => Number(a[0]) - Number(b[0])),
    [
      [24, 'ranked', true],
      [26, 'ranked', true],
    ],
    `the two comparison lambdas, both in ranked: ${wholeShown}`,
  );
  assert.equal(
    get(row('Work.busy'), 'within'),
    undefined,
    `a named function needs no placing: ${wholeShown}`,
  );
  // The override calling super is marked, as its self time holds the base's. The base is not.
  assert.deepEqual(
    [
      get(row('Work.bout'), 'line'),
      get(row('Work.bout'), 'selfIncludesSuper'),
      get(row('League.bout'), 'calls'),
      get(row('League.bout'), 'selfIncludesSuper'),
    ],
    [31, true, 1, undefined],
    `Work.bout calls super, League.bout does not: ${wholeShown}`,
  );

  // Its two callers, from the source, each with its own numbers from the same profile. The
  // comment and the string naming it are not code.
  const sites = asArray(get(whole, 'callers', 'sites')).map((one) => [
    get(one, 'script'),
    get(one, 'line'),
    get(one, 'within'),
    get(one, 'called'),
    get(one, 'withinCalls'),
  ]);
  assert.deepEqual(
    sites.toSorted((a, b) => Number(a[1]) - Number(b[1])),
    [
      ['res://harness/work.gd', 13, 'busy', true, 1],
      ['res://harness/work.gd', 19, '_ready', true, 1],
    ],
    `ranked is called from busy and from _ready: ${wholeShown}`,
  );
  assert.deepEqual(
    asArray(get(whole, 'callers', 'rows')).map((one) => [get(one, 'function'), get(one, 'calls')]),
    [['Work.ranked', 2]],
    `beside the function's own row: ${wholeShown}`,
  );
  assert.match(String(get(whole, 'callers', 'note')), /^Found by name in the project's scripts/, wholeShown);
}

/** A frame with more functions than the debugger queue holds names for is capped and says so. */
async function checksTheBurstProfile({ profiledRun }: ProfiledRuns): Promise<void> {
  // Every function counted is named, and the answer says the totals stopped at the most a frame
  // may carry: without the cap 2500 functions came back with hundreds of them as bare numbers.
  const burst = await profiledRun('burst', true, { limit: 5000 });
  const burstShown = JSON.stringify(burst).slice(0, 2000);
  const burstRows = asArray(get(burst, 'functions'));
  assert.deepEqual(
    burstRows
      .filter((one) => String(get(one, 'function')).startsWith('#'))
      .map((one) => get(one, 'function')),
    [],
    `no function is left as a bare number: ${burstShown}`,
  );
  // Every place in the totals is a row, an addon function, one never called or one of the two
  // calibration functions. How many are rows is the engine's order among functions too quick to
  // measure: on the same code macOS kept 1000 of the 2500 and Windows and Linux more.
  const most = frameFunctionsFor(queuedMessagesOf(null));
  const unrunSaid =
    /(?:^|\. )(One|\d+) of the 1536 (?:is a function|are functions) counted as never called/.exec(
      String(get(burst, 'note')),
    )?.[1];
  const unrun = unrunSaid === undefined ? 0 : unrunSaid === 'One' ? 1 : Number(unrunSaid);
  const methodsSaid =
    /(?:^|\. )(One|\d+) of the 1536 (?:is an engine method|are engine methods) the scripts called/.exec(
      String(get(burst, 'note')),
    )?.[1];
  const methodPlaces = methodsSaid === undefined ? 0 : methodsSaid === 'One' ? 1 : Number(methodsSaid);
  const placed = burstRows.length + asNumber(get(burst, 'runtimeAddonFunctions')) + unrun + methodPlaces;
  assert.ok(
    burstRows.length > 0 && placed >= most - 2 && placed <= most,
    `the totals' ${String(most)} places are all accounted for: ${burstRows.length} rows, ${String(get(burst, 'runtimeAddonFunctions'))} addon functions, ${String(unrun)} never called, ${String(methodPlaces)} engine methods; note: ${String(get(burst, 'note'))}, ${burstShown}`,
  );
  // A sentence of the note rather than its start: the notes before it depend on timing, and on a
  // fast runner a runtime function called a dozen times in two microseconds is mostly overhead.
  assert.match(
    String(get(burst, 'note')),
    /(?:^|\. )The engine's totals carried the most functions the profiler asks for, 1536,/,
    `the note: ${String(get(burst, 'note'))}`,
  );
}

/** A run started without profile is refused, and one without the runtime addon admits what it lacks. */
async function checksProfilesWithoutTheEnginesTotals(runs: ProfiledRuns): Promise<void> {
  const { project, profiledRun } = runs;
  const unprofiled = await profiledRun('once', false);
  assert.match(String(unprofiled), /started without profile: true/, String(unprofiled));
  assert.equal(
    get(runs.started, 'profile'),
    undefined,
    `nor does its start say otherwise: ${JSON.stringify(runs.started)}`,
  );

  // Whether the engine's one frame survives the exit is a race in the engine, measured going both
  // ways on one machine, so either answer is right here as long as it admits what it lacks.
  writeFileSync(join(project, 'project.godot'), profiledSettings(false));
  const lost = await profiledRun('once', true);
  const lostShown = JSON.stringify(lost);
  assert.equal(get(lost, 'connected'), true, lostShown);
  assert.equal(get(lost, 'complete'), false, lostShown);
  assert.match(
    String(get(lost, 'note')),
    Number(get(lost, 'frames')) === 0
      ? /ended before a frame of the profile reached this server/
      : /^These are the one frame that arrived, summed, without the engine's own totals/,
    lostShown,
  );
  assert.match(String(get(lost, 'note')), /no gdharness runtime addon/, lostShown);
  if (Number(get(lost, 'frames')) === 1) {
    // What the note says of such a scene: its one frame holds all of the work done in _ready.
    const lostRows = asArray(get(lost, 'functions'));
    const lostRow = (name: string): unknown => lostRows.find((one) => get(one, 'function') === name);
    assert.deepEqual(
      [get(lostRow('Work.busy'), 'calls'), get(lostRow('Work.square'), 'calls')],
      [1, 200000],
      lostShown,
    );
  }
}

/** A scene with no runtime addon sums the frames that arrive, and counts each once. */
async function checksSummedFrames({ profiledRun }: ProfiledRuns): Promise<void> {
  const summed = await profiledRun('frames', true);
  const summedShown = JSON.stringify(summed);
  assert.equal(get(summed, 'complete'), false, summedShown);
  assert.match(
    String(get(summed, 'note')),
    /frames that arrived, summed, without the engine's own totals/,
    summedShown,
  );
  // Which of the scene's 30 frames arrive is the engine's timing: nothing holds the start for the
  // profiler without the runtime addon, and the queue is not emptied at the exit. Measured here
  // as all 30, and on a loaded Linux runner as 12. What holds either way is that the frames that
  // came are counted once each, in an unbroken run of the game's own numbers, and that frames
  // missed at the start are said.
  const frames = asNumber(get(summed, 'frames'));
  const firstFrame = asNumber(get(summed, 'firstFrame'));
  const lastFrame = asNumber(get(summed, 'lastFrame'));
  assert.ok(frames >= 1 && firstFrame >= 0 && lastFrame <= 29, `the scene's frames, 0 to 29: ${summedShown}`);
  assert.equal(lastFrame - firstFrame + 1, frames, `an unbroken run of them: ${summedShown}`);
  const perFrame = asArray(get(summed, 'functions')).find((one) => get(one, 'function') === 'each_frame');
  assert.equal(get(perFrame, 'calls'), frames, `called once a frame: ${summedShown}`);
  if (firstFrame > 0) {
    assert.match(
      String(get(summed, 'note')),
      new RegExp(`The profiler came on at the game's frame ${firstFrame},`),
      summedShown,
    );
  }
}

/** The runtime leaving mid-run does not end the profile, and threads' time is summed and said. */
async function checksShedAndFannedProfiles({ project, profiledRun }: ProfiledRuns): Promise<void> {
  // The runtime leaving mid-run is not the game quitting: the profiler stays on and the frames
  // after it are counted, rather than the engine's totals arriving then and nothing after them.
  writeFileSync(join(project, 'project.godot'), profiledSettings(true));
  // Every row asked for: each_frame's self time is tiny, and on Linux the runtime's own start-up
  // functions outranked it in a table of ten.
  const shed = await profiledRun('shed', true, { limit: 100 });
  const shedShown = JSON.stringify(shed);
  const shedEach = asArray(get(shed, 'functions')).find((one) => get(one, 'function') === 'each_frame');
  assert.ok(Number(get(shedEach, 'calls')) >= 25, `the frames after the runtime went: ${shedShown}`);

  // Every thread's time is added to the same function, so eight tasks on the worker threads sum
  // to more than the run lasted, and the note says why rather than leaving it to super calls.
  const fanned = await profiledRun('fanned', true, { limit: 100 });
  const fannedShown = JSON.stringify(fanned);
  const spin = asArray(get(fanned, 'functions')).find((one) => get(one, 'function') === 'spin');
  assert.equal(get(spin, 'calls'), 8, fannedShown);
  // Side by side rather than in turn: one worker running the eight sums to the wait and no more,
  // and the waiting function's own self time then carries scriptMs past coveredMs by itself.
  const fanOut = asArray(get(fanned, 'functions')).find((one) => get(one, 'function') === 'fan_out');
  assert.ok(
    Number(get(spin, 'selfMs')) > 1.5 * Number(get(fanOut, 'selfMs')),
    `the tasks ran on several workers at once: ${fannedShown}`,
  );
  assert.ok(
    Number(get(fanned, 'scriptMs')) > Number(get(fanned, 'coveredMs')),
    `the threads' time summed is more than the time covered: ${fannedShown}`,
  );
  assert.match(
    String(get(fanned, 'note')),
    /scriptMs, [\d.]+ms, is more than the \d+ms the profile covers\. One thread cannot spend more time than passes, so that is functions running on several threads at once/,
    fannedShown,
  );
}

/** A stopped run keeps its profile, complete with the engine's totals. */
async function checksAStoppedRunsProfile({ project, call }: ProfiledRuns): Promise<void> {
  // Stopped rather than quitting: the stop takes the run's note away, and the profile is still
  // the run's. Read from the note, it was refused as a run started without profile: true.
  const kept = await call({
    op: 'start',
    projectPath: project,
    scene: 'harness/kept.tscn',
    headless: true,
    profile: true,
    runtimeWaitMs: 0,
  });
  assert.match(kept, /"started": true/, kept);
  const framesBy = Date.now() + 60_000;
  let going: string;
  for (;;) {
    going = await call({ op: 'profile', limit: 10 });
    const read = going.trimStart().startsWith('{') ? (JSON.parse(going) as unknown) : null;
    if (Number(get(read, 'frames')) >= 10) {
      break;
    }
    assert.ok(Date.now() < framesBy, `ten frames of the profile within a minute: ${going}`);
    await delay(250);
  }
  // Ended by its process: a game that closes quits its tree, and the runtime sends the totals as
  // a game quits whatever the stop does.
  const stopped = await call({ op: 'stop', graceful: false });
  assert.match(stopped, /"endedThrough": "(keeper|signal)"/, stopped);
  const after = await call({ op: 'profile', limit: 100, callersOf: '@pace_getter' });
  assert.ok(after.trimStart().startsWith('{'), `the stopped run's profile: ${after}`);
  const afterRead = JSON.parse(after) as unknown;
  assert.equal(get(afterRead, 'running'), false, after);
  // The stop has the runtime send the engine's totals before it ends the game, which ended by
  // its process would otherwise take them with it. Reported from game-a: every
  // stopped profile came back complete false.
  assert.equal(get(afterRead, 'complete'), true, `the engine's own totals: ${after}`);
  const afterRows = asArray(get(afterRead, 'functions'));
  assert.ok(
    Number(
      get(
        afterRows.find((one) => get(one, 'function') === 'each_frame'),
        'calls',
      ),
    ) >= 10,
    `the frames summed before the stop: ${after}`,
  );
  // The get block, as the engine names it, with its property. Asked about by that name, its
  // places are where the property is read.
  assert.deepEqual(
    [
      get(
        afterRows.find((one) => get(one, 'function') === '@pace_getter'),
        'property',
      ),
    ],
    ['pace'],
    after,
  );
  assert.deepEqual(
    asArray(get(afterRead, 'callers', 'rows')).map((one) => get(one, 'function')),
    ['@pace_getter'],
    after,
  );
  assert.deepEqual(
    asArray(get(afterRead, 'callers', 'sites')).map((one) => [get(one, 'line'), get(one, 'within')]),
    [[12, 'each_frame']],
    after,
  );
}

/**
 * A call through an engine method leaves the caller's self time and is given apart, as engineMs.
 *
 * `outer` reaches `inner` through `callv` on a typed variable, the shape of a dispatch table. The
 * engine takes such a call out of the caller's self time only when it profiles native calls, and
 * lists each engine method the script called as a row of its own whose time holds the script it
 * reached. Read as a script function, that row counts `inner` a second time.
 *
 * Three runs: one that quits, read from the engine's totals, and one read while it plays, from the
 * frames summed. Only the frames carry every engine method's row, since GDScript clears them at
 * each frame's end and its totals hold those since the last frame alone. The third reaches outer
 * through callv in turn, and the engine files both calls under outer.
 */
export async function testACallThroughAnEngineMethodLeavesTheCallersSelfTime(): Promise<void> {
  const engine = resolveGodotPath();
  if (!engine) {
    if (process.env['GDHARNESS_REQUIRE_GODOT']) {
      throw new Error('GDHARNESS_REQUIRE_GODOT is set and GODOT_PATH names no existing file.');
    }
    console.log('engine method profile regression skipped (Godot not found)');
    return;
  }
  const project = mkdtempSync(join(tmpdir(), 'gdharness-profiled-native-'));
  const runtimeDir = mkdtempSync(join(tmpdir(), 'gdharness-profiled-native-rt-'));
  try {
    cpSync(
      join('src', 'godot', 'addons', 'gdharness_runtime'),
      join(project, 'addons', 'gdharness_runtime'),
      { recursive: true },
    );
    writeFileSync(
      join(project, 'project.godot'),
      '; Engine configuration file.\nconfig_version=5\n\n[application]\nconfig/name="Native"\n' +
        '\n[autoload]\n\nGdharnessRuntime="*res://addons/gdharness_runtime/runtime_autoload.gd"\n',
    );
    writeFileSync(
      join(project, 'dispatch.gd'),
      [
        'extends Node',
        '',
        '',
        'func inner() -> int:',
        '\tvar sum := 0',
        '\tfor i in 400000:',
        '\t\tsum += i % 7',
        '\treturn sum',
        '',
        '',
        // Typed, so the compiler calls callv by its method bind. On self it would be a dynamic call,
        // which the engine times whatever it profiles.
        'func outer() -> int:',
        '\tvar target: Object = self',
        '\treturn target.callv(&"inner", [])',
        '',
        '',
        'func _ready() -> void:',
        '\tvar sum := 0',
        '\tfor round in 10:',
        '\t\tsum += outer()',
        '\tprint(sum)',
        '\tget_tree().quit()',
        '',
      ].join('\n'),
    );
    writeFileSync(
      join(project, 'dispatch.tscn'),
      '[gd_scene load_steps=2 format=3]\n\n[ext_resource type="Script" path="res://dispatch.gd" id="1"]\n\n' +
        '[node name="Dispatch" type="Node"]\nscript = ExtResource("1")\n',
    );
    writeFileSync(
      join(project, 'looped.gd'),
      [
        'extends "res://dispatch.gd"',
        '',
        '',
        'func _ready() -> void:',
        '\tpass',
        '',
        '',
        'func _process(_delta: float) -> void:',
        '\touter()',
        '',
      ].join('\n'),
    );
    writeFileSync(
      join(project, 'looped.tscn'),
      '[gd_scene load_steps=2 format=3]\n\n[ext_resource type="Script" path="res://looped.gd" id="1"]\n\n' +
        '[node name="Looped" type="Node"]\nscript = ExtResource("1")\n',
    );
    // outer reached through callv in turn: the engine files outer's own callv under relay's too.
    writeFileSync(
      join(project, 'relayed.gd'),
      [
        'extends "res://dispatch.gd"',
        '',
        '',
        'func relay() -> Variant:',
        '\tvar target: Object = self',
        '\treturn target.callv(&"outer", [])',
        '',
        '',
        'func _ready() -> void:',
        '\tfor round in 5:',
        '\t\trelay()',
        '\tget_tree().quit()',
        '',
      ].join('\n'),
    );
    writeFileSync(
      join(project, 'relayed.tscn'),
      '[gd_scene load_steps=2 format=3]\n\n[ext_resource type="Script" path="res://relayed.gd" id="1"]\n\n' +
        '[node name="Relayed" type="Node"]\nscript = ExtResource("1")\n',
    );
    // What both runs must answer: inner's work once, as its own self time and as outer's engine time.
    const judged = (answered: string, outerCalls: number | null): void => {
      const profile: unknown = JSON.parse(answered);
      const rows = asArray(get(profile, 'functions'));
      const row = (name: string): unknown => rows.find((one) => get(one, 'function') === name);
      const inner = row('inner');
      const outer = row('outer');
      if (outerCalls !== null) {
        assert.deepEqual([get(inner, 'calls'), get(outer, 'calls')], [outerCalls, outerCalls], answered);
      }
      const innerSelf = asNumber(get(inner, 'selfMs'), `inner has a self time: ${answered}`);
      const outerSelf = asNumber(get(outer, 'selfMs'), `outer has a self time: ${answered}`);
      const outerEngine = asNumber(get(outer, 'engineMs'), `outer has engine time: ${answered}`);
      assert.ok(innerSelf > 20, `inner did the work: ${answered}`);
      assert.ok(
        outerSelf < innerSelf / 5,
        `outer's self time is its own, without the call through callv: ${answered}`,
      );
      assert.ok(
        outerEngine >= innerSelf * 0.9,
        `outer's call through callv is its engine time, inner's work included: ${answered}`,
      );
      assert.equal(get(inner, 'engineMs'), undefined, `inner calls no engine method: ${answered}`);
      assert.deepEqual(
        rows.map((one) => String(get(one, 'function'))).filter((name) => /callv|get_tree|quit/.test(name)),
        [],
        `no engine method is a row: ${answered}`,
      );
      const scriptMs = asNumber(get(profile, 'scriptMs'), `the profile sums its script time: ${answered}`);
      // The functions that start the dispatch keep print, which the engine never times apart, and any
      // pause of the machine in their self time. The bound is on what the dispatch itself adds.
      const startersSelf = rows
        .filter((one) => !['inner', 'outer'].includes(String(get(one, 'function'))))
        .map((one) => asNumber(get(one, 'selfMs'), `every row has a self time: ${answered}`))
        .reduce((sum, self) => sum + self, 0);
      assert.ok(scriptMs - startersSelf < innerSelf * 1.5, `scriptMs counts inner's work once: ${answered}`);
    };
    const server = new ServerProcess({
      env: { GODOT_PATH: engine, GDHARNESS_RUNTIME_DIR: runtimeDir, GDHARNESS_PROJECT: project },
    });
    try {
      await server.initialize('regression-test');
      const call = async (args: Record<string, unknown>): Promise<string> =>
        textOf(
          await server.request('tools/call', { name: 'editor_run', arguments: args }, ENGINE_CALL_TIMEOUT_MS),
        ) ?? '';
      const started = await call({
        op: 'start',
        projectPath: project,
        scene: 'dispatch.tscn',
        headless: true,
        profile: true,
        engineCalls: true,
        runtimeWaitMs: 0,
      });
      assert.match(started, /"started": true/, started);
      const waited = await call({ op: 'wait', timeoutMs: 60_000 });
      assert.match(waited, /"running": false/, `the run ended: ${waited}`);
      const answered = await call({ op: 'profile', limit: 100 });
      assert.equal(get(JSON.parse(answered), 'complete'), true, answered);
      judged(answered, 10);

      const looped = await call({
        op: 'start',
        projectPath: project,
        scene: 'looped.tscn',
        headless: true,
        profile: true,
        engineCalls: true,
        runtimeWaitMs: 60_000,
      });
      assert.match(looped, /"started": true/, looped);
      let playing = '';
      const deadline = Date.now() + 60_000;
      while (Date.now() < deadline) {
        playing = await call({ op: 'profile', limit: 100 });
        if (Number(get(JSON.parse(playing), 'frames')) >= 20) {
          break;
        }
        await delay(250);
      }
      assert.equal(get(JSON.parse(playing), 'complete'), false, `read while it plays: ${playing}`);
      judged(playing, null);
      const stopped = await call({ op: 'stop' });
      assert.match(stopped, /"stopped": true/, stopped);

      const relayedStart = await call({
        op: 'start',
        projectPath: project,
        scene: 'relayed.tscn',
        headless: true,
        profile: true,
        engineCalls: true,
        runtimeWaitMs: 0,
      });
      assert.match(relayedStart, /"started": true/, relayedStart);
      const relayedWait = await call({ op: 'wait', timeoutMs: 60_000 });
      assert.match(relayedWait, /"running": false/, `the run ended: ${relayedWait}`);
      const relayed = await call({ op: 'profile', limit: 100 });
      const relayedRows = asArray(get(JSON.parse(relayed), 'functions'));
      const relayedInner = asNumber(
        get(
          relayedRows.find((one) => get(one, 'function') === 'inner'),
          'selfMs',
        ),
        `inner did the work: ${relayed}`,
      );
      // The engine filed both calls through callv under outer, twice what its own took. No row's
      // engine time is more than its calls took, and none counts inner's work twice.
      const overstated = relayedRows.filter(
        (one) =>
          Number(get(one, 'engineMs') ?? 0) > Number(get(one, 'totalMs')) - Number(get(one, 'selfMs')) + 0.01,
      );
      assert.deepEqual(overstated, [], `no engine time beyond what the calls took: ${relayed}`);
      assert.ok(
        relayedRows.every((one) => Number(get(one, 'engineMs') ?? 0) < relayedInner * 1.5),
        `inner's work is in no row's engine time twice: ${relayed}`,
      );
    } finally {
      await server.stop();
    }
  } finally {
    sweep(project);
    sweep(runtimeDir);
  }
}

/**
 * A profiled run times no native calls unless the start asks for them with engineCalls.
 *
 * With the engine timing them, a dynamic call to free() has the engine read the freed object's
 * class afterwards, which crashes a game on Linux and macOS. Windows survives that read, so the
 * scene that frees objects through an untyped call guards the default and does not reproduce the
 * crash.
 *
 * - engineCalls without profile is refused, naming profile: true.
 * - a default profiled run carries no engineMs on any row, and its note names engineCalls.
 * - a profiled run whose script frees objects through an untyped call ends cleanly.
 */
export async function testAProfiledRunTimesNoNativeCallsUnlessAsked(): Promise<void> {
  const engine = resolveGodotPath();
  if (!engine) {
    if (process.env['GDHARNESS_REQUIRE_GODOT']) {
      throw new Error('GDHARNESS_REQUIRE_GODOT is set and GODOT_PATH names no existing file.');
    }
    console.log('native call opt-in regression skipped (Godot not found)');
    return;
  }
  const project = mkdtempSync(join(tmpdir(), 'gdharness-profiled-optin-'));
  const runtimeDir = mkdtempSync(join(tmpdir(), 'gdharness-profiled-optin-rt-'));
  try {
    cpSync(
      join('src', 'godot', 'addons', 'gdharness_runtime'),
      join(project, 'addons', 'gdharness_runtime'),
      { recursive: true },
    );
    writeFileSync(
      join(project, 'project.godot'),
      '; Engine configuration file.\nconfig_version=5\n\n[application]\nconfig/name="OptIn"\n' +
        '\n[autoload]\n\nGdharnessRuntime="*res://addons/gdharness_runtime/runtime_autoload.gd"\n',
    );
    const scene = (name: string, body: string[]): void => {
      writeFileSync(join(project, `${name}.gd`), ['extends Node', '', '', ...body, ''].join('\n'));
      writeFileSync(
        join(project, `${name}.tscn`),
        `[gd_scene load_steps=2 format=3]\n\n[ext_resource type="Script" path="res://${name}.gd" id="1"]\n\n[node name="Run" type="Node"]\nscript = ExtResource("1")\n`,
      );
    };
    scene('dispatch', [
      'func inner() -> int:',
      '\tvar sum := 0',
      '\tfor i in 400000:',
      '\t\tsum += i % 7',
      '\treturn sum',
      '',
      '',
      // Typed, so the compiler calls callv by its method bind, which only a native-timing profiler
      // takes out of the caller's self time.
      'func outer() -> int:',
      '\tvar target: Object = self',
      '\treturn int(target.callv(&"inner", []))',
      '',
      '',
      'func _ready() -> void:',
      '\tfor round in 5:',
      '\t\touter()',
      '\tget_tree().quit()',
    ]);
    scene('freeing', [
      'func _ready() -> void:',
      '\tfor i in 2000:',
      '\t\tvar o: Variant = Node.new()',
      '\t\to.free()',
      '\tprint("freed")',
      '\tget_tree().quit()',
    ]);
    const server = new ServerProcess({
      env: { GODOT_PATH: engine, GDHARNESS_RUNTIME_DIR: runtimeDir, GDHARNESS_PROJECT: project },
    });
    try {
      await server.initialize('regression-test');
      const ask = async (args: Record<string, unknown>): Promise<JsonRpcMessage> =>
        await server.request('tools/call', { name: 'editor_run', arguments: args }, ENGINE_CALL_TIMEOUT_MS);
      const call = async (args: Record<string, unknown>): Promise<string> => textOf(await ask(args)) ?? '';

      const refused = await ask({
        op: 'start',
        projectPath: project,
        scene: 'dispatch.tscn',
        headless: true,
        engineCalls: true,
      });
      const refusal = textOf(refused) ?? '';
      assert.equal(get(refused.result, 'isError'), true, `engineCalls alone is refused: ${refusal}`);
      assert.match(refusal, /profile: true/, `the refusal names what makes it work: ${refusal}`);

      const started = await call({
        op: 'start',
        projectPath: project,
        scene: 'dispatch.tscn',
        headless: true,
        profile: true,
        runtimeWaitMs: 0,
      });
      assert.match(started, /"started": true/, started);
      const waited = await call({ op: 'wait', timeoutMs: 60_000 });
      assert.match(waited, /"running": false/, `the run ended: ${waited}`);
      const answered = await call({ op: 'profile', limit: 100 });
      const profile: unknown = JSON.parse(answered);
      assert.equal(get(profile, 'complete'), true, answered);
      const rows = asArray(get(profile, 'functions'));
      assert.ok(rows.length > 0, `the run has rows: ${answered}`);
      assert.deepEqual(
        rows.filter((one) => get(one, 'engineMs') !== undefined),
        [],
        `no row carries engineMs without engineCalls: ${answered}`,
      );
      assert.match(
        String(get(profile, 'note')),
        /callv, stay in the caller's selfMs.*engineCalls: true/,
        `the note names engineCalls: ${answered}`,
      );

      const freed = await call({
        op: 'start',
        projectPath: project,
        scene: 'freeing.tscn',
        headless: true,
        profile: true,
        runtimeWaitMs: 0,
      });
      assert.match(freed, /"started": true/, freed);
      const freedWait = await call({ op: 'wait', timeoutMs: 60_000 });
      assert.match(freedWait, /"running": false/, `the run ended: ${freedWait}`);
      assert.equal(get(JSON.parse(freedWait), 'exitCode'), 0, `it ended cleanly: ${freedWait}`);
      assert.match(freedWait, /freed/, `the script reached its end: ${freedWait}`);
    } finally {
      await server.stop();
    }
  } finally {
    sweep(project);
    sweep(runtimeDir);
  }
}

/**
 * A profile since a mark answers for one action apart from the boot.
 *
 * #1147: profiling a press in a running game summed everything from the game's start, so the
 * boot's hundreds of milliseconds sat in the same rows as a press's few, and game-b read callersOf
 * before and after each action and subtracted by hand, one function per call. This is the check the
 * issue gives: a scene that runs boot() once in _ready and press() when invoked, marked after the
 * boot, then pressed three times. The mark is read again by a second server, since the harness can
 * replace a server between the mark and the read.
 */
export async function testAProfileSinceAMarkAnswersForOneAction(): Promise<void> {
  const now: ProfileTotals = {
    startedAt: 7,
    lastFrameAt: 900,
    frames: 30,
    complete: false,
    unreadable: 1,
    cappedFrames: 2,
    functions: {
      'res://main.gd::4::boot': { calls: 1, selfSeconds: 0.1, totalSeconds: 0.1 },
      'res://main.gd::9::press': { calls: 5, selfSeconds: 0.05, totalSeconds: 0.06 },
      'res://main.gd::14::fresh': { calls: 2, selfSeconds: 0.002, totalSeconds: 0.002 },
      'res://main.gd::18::shrinking': { calls: 1, selfSeconds: 0.001, totalSeconds: 0.001 },
      'res://addons/gdharness_runtime/runtime_autoload.gd::40::_profiler_probe': {
        calls: 100,
        selfSeconds: 0.0002,
        totalSeconds: 0.0002,
      },
    },
  };
  const mark: ProfileTotals = {
    ...now,
    frames: 10,
    unreadable: 0,
    cappedFrames: 1,
    functions: {
      'res://main.gd::4::boot': { calls: 1, selfSeconds: 0.1, totalSeconds: 0.1 },
      'res://main.gd::9::press': { calls: 2, selfSeconds: 0.02, totalSeconds: 0.025 },
      'res://main.gd::18::shrinking': { calls: 3, selfSeconds: 0.003, totalSeconds: 0.003 },
      'res://main.gd::22::gone': { calls: 1, selfSeconds: 0.001, totalSeconds: 0.001 },
      'res://addons/gdharness_runtime/runtime_autoload.gd::40::_profiler_probe': {
        calls: 100,
        selfSeconds: 0.0002,
        totalSeconds: 0.0002,
      },
    },
  };
  const since = totalsSince(now, mark);
  assert.ok(since !== null, 'a profile that went on from the mark counts from it');
  const press = since.totals.functions['res://main.gd::9::press'];
  assert.deepEqual(
    [
      Object.keys(since.totals.functions).toSorted(),
      press?.calls,
      Math.round((press?.selfSeconds ?? 0) * 1e6),
      Math.round((press?.totalSeconds ?? 0) * 1e6),
      since.totals.frames,
      since.totals.unreadable,
      since.totals.cappedFrames,
      since.shrunk,
    ],
    [
      [
        'res://addons/gdharness_runtime/runtime_autoload.gd::40::_profiler_probe',
        'res://main.gd::14::fresh',
        'res://main.gd::9::press',
      ],
      3,
      30000,
      35000,
      20,
      1,
      1,
      2,
    ],
    'what each function added, a new one whole, the calibration kept whole for the per-call cost, and the two that read less than at the mark left out and counted',
  );
  assert.deepEqual(
    [totalsSince({ ...now, frames: 9 }, mark), totalsSince({ ...now, startedAt: 8 }, mark)],
    [null, null],
    'a profile with fewer frames than the mark, or switched on at another time, was started again since',
  );

  const engine = resolveGodotPath();
  if (!engine) {
    if (process.env['GDHARNESS_REQUIRE_GODOT']) {
      throw new Error('GDHARNESS_REQUIRE_GODOT is set and GODOT_PATH names no existing file.');
    }
    console.log('profile mark regression skipped (Godot not found)');
    return;
  }
  const project = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-profile-mark-'));
  const runtimeDir = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-profile-mark-rt-'));
  cpSync(join('src', 'godot', 'addons', 'gdharness_runtime'), join(project, 'addons', 'gdharness_runtime'), {
    recursive: true,
  });
  writeFileSync(
    join(project, 'project.godot'),
    'config_version=5\n\n[application]\nconfig/name="Marked"\nrun/main_scene="res://main.tscn"\n\n[autoload]\n\nGdharnessRuntime="*res://addons/gdharness_runtime/runtime_autoload.gd"\n',
  );
  writeFileSync(
    join(project, 'main.gd'),
    [
      'extends Node',
      '',
      'var sum := 0',
      '',
      '',
      'func boot() -> void:',
      '\tfor i in 300000:',
      '\t\tsum += i % 7',
      '',
      '',
      'func step(n: int) -> int:',
      '\treturn n % 11',
      '',
      '',
      'func press() -> int:',
      '\tfor i in 20000:',
      '\t\tsum += i % 3',
      '\treturn step(sum)',
      '',
      '',
      'func _ready() -> void:',
      '\tboot()',
      '',
    ].join('\n'),
  );
  writeFileSync(
    join(project, 'main.tscn'),
    '[gd_scene load_steps=2 format=3]\n\n[ext_resource type="Script" path="res://main.gd" id="1"]\n\n[node name="Main" type="Node"]\nscript = ExtResource("1")\n',
  );
  const env = { GODOT_PATH: engine, GDHARNESS_RUNTIME_DIR: runtimeDir, GDHARNESS_PROJECT: project };
  const caller = (server: ServerProcess) => async (name: string, args: Record<string, unknown>) => {
    const said =
      textOf(await server.request('tools/call', { name, arguments: args }, ENGINE_CALL_TIMEOUT_MS)) ?? '';
    return { said, parsed: said.trimStart().startsWith('{') ? (JSON.parse(said) as unknown) : null };
  };
  // Undefined for a refusal too, so the assertion reading it prints what was said instead.
  const callsOf = (answer: unknown, fn: string): number | undefined => {
    const rows = get(answer, 'functions');
    return Array.isArray(rows)
      ? rows.filter((row) => get(row, 'function') === fn).map((row) => Number(get(row, 'calls')))[0]
      : undefined;
  };
  const until = async (
    ask: () => Promise<{ said: string; parsed: unknown }>,
    done: (parsed: unknown) => boolean,
    what: string,
  ): Promise<unknown> => {
    const deadline = Date.now() + 30_000;
    let last = '';
    while (Date.now() < deadline) {
      const { said, parsed } = await ask();
      last = said;
      if (parsed !== null && done(parsed)) {
        return parsed;
      }
      await delay(250);
    }
    throw new assert.AssertionError({ message: `${what}; the last answer was ${last}` });
  };

  const first = new ServerProcess({ env });
  let second: ServerProcess | null = null;
  try {
    await first.initialize('profile-mark');
    const call = caller(first);
    const started = await call('editor_run', {
      op: 'start',
      projectPath: project,
      headless: true,
      profile: true,
      runtimeWaitMs: 30_000,
    });
    assert.match(started.said, /"started": true/, started.said);
    await until(
      () => call('editor_run', { op: 'profile' }),
      (parsed) => callsOf(parsed, 'boot') === 1,
      'the boot reached the profile',
    );

    const unmarked = await call('editor_run', { op: 'profile', since: 'mark' });
    assert.match(
      unmarked.said,
      /^No mark has been set in this run, so there is nothing to count from\./,
      unmarked.said,
    );
    const later = await call('editor_run', { op: 'profile', since: 'later' });
    assert.match(later.said, /^editor_run takes since only as mark, not "later"\./, later.said);

    const marked = await call('editor_run', { op: 'profile', mark: true });
    assert.equal(get(marked.parsed, 'marked'), true, marked.said);
    assert.equal(callsOf(marked.parsed, 'boot'), 1, `the mark answers as usual: ${marked.said}`);

    for (let i = 0; i < 3; i++) {
      const pressed = await call('runtime_invoke', {
        op: 'call',
        nodePath: '/root/Main',
        method: 'press',
        args: [],
      });
      assert.ok(pressed.parsed !== null, pressed.said);
    }
    const sinceMark = await until(
      () => call('editor_run', { op: 'profile', since: 'mark', callersOf: 'step' }),
      (parsed) => callsOf(parsed, 'press') === 3,
      'three presses since the mark',
    );
    const shown = JSON.stringify(sinceMark);
    assert.equal(
      callsOf(sinceMark, 'boot'),
      undefined,
      `the boot is not in what was added since the mark: ${shown}`,
    );
    assert.deepEqual(
      [get(sinceMark, 'since'), typeof get(sinceMark, 'markSetMsAgo'), callsOf(sinceMark, 'step')],
      ['mark', 'number', 3],
      shown,
    );
    assert.deepEqual(
      asArray(get(sinceMark, 'callers', 'sites')).map((one) => [get(one, 'within'), get(one, 'withinCalls')]),
      [['press', 3]],
      `callersOf reads the same difference: ${shown}`,
    );
    assert.match(String(get(sinceMark, 'note')), /^Counted from the mark set \d+ms ago: /, shown);
    // The presses went through runtime_invoke, so the runtime addon served them inside the game.
    assert.deepEqual(
      [
        asArray(get(sinceMark, 'functions')).filter((row) =>
          String(get(row, 'script')).startsWith('res://addons/gdharness_runtime/'),
        ).length,
        typeof get(sinceMark, 'runtimeAddonMs'),
      ],
      [0, 'number'],
      `the addon serving the presses is summed apart from the game's rows: ${shown}`,
    );

    const whole = await call('editor_run', { op: 'profile' });
    assert.deepEqual(
      [callsOf(whole.parsed, 'boot'), callsOf(whole.parsed, 'press')],
      [1, 3],
      `without since, the whole run as before: ${whole.said}`,
    );

    // The harness replaces a server by ending the old one, so the game outlives it and the next
    // server of the project takes it over, mark included.
    const gone = new Promise<void>((done) => {
      first.child.once('exit', () => {
        done();
      });
    });
    first.child.kill('SIGKILL');
    await gone;
    second = new ServerProcess({ env });
    await second.initialize('profile-mark-again');
    const again = caller(second);
    const read = await again('editor_run', { op: 'profile', since: 'mark' });
    assert.equal(
      callsOf(read.parsed, 'press'),
      3,
      `a server that replaced the one that set the mark reads it: ${read.said}`,
    );

    const lap = await again('editor_run', { op: 'profile', since: 'mark', mark: true });
    assert.deepEqual(
      [callsOf(lap.parsed, 'press'), get(lap.parsed, 'marked')],
      [3, true],
      `since and mark together answer from the old mark and then move it: ${lap.said}`,
    );
    await again('runtime_invoke', { op: 'call', nodePath: '/root/Main', method: 'press', args: [] });
    await until(
      () => again('editor_run', { op: 'profile', since: 'mark' }),
      (parsed) => callsOf(parsed, 'press') === 1,
      'one press since the moved mark',
    );
    await again('editor_run', { op: 'stop' });
  } finally {
    await second?.stop();
    await first.stop();
    sweep(project);
    sweep(runtimeDir);
  }
}
